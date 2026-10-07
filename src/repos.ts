import { authenticate, hasPermission, repoPermission, requireAuth, requirePermission } from "./auth.ts";
import { isArtifactsError } from "./artifacts.ts";
import { fail, json, noContent, readJson, text } from "./http.ts";
import type { CiRunner, Env, RepoContext, RepoRow } from "./types.ts";

export async function findRepo(env: Env, owner: string, name: string): Promise<RepoRow | null> {
  return env.DB.prepare(
    "SELECT * FROM repositories WHERE owner_slug = ?1 AND name = ?2"
  ).bind(owner, name).first<RepoRow>();
}

// Owner segments that collide with Worker routes.
const RESERVED_OWNERS = new Set(["api"]);

function orgCanCreate(role: string): boolean {
  return role.split(",").map((item) => item.trim()).some((item) => item === "owner" || item === "admin");
}

export async function createRepo(request: Request, env: Env): Promise<Response> {
  const principal = await requireAuth(request, env);
  const body = await request.json() as {
    name?: string;
    owner?: string;
    ownerType?: "user" | "org";
    description?: string;
    visibility?: "public" | "private";
    ciRunner?: CiRunner;
  };

  const name = body.name?.trim();
  const ownerType = body.ownerType ?? "user";
  const visibility = body.visibility ?? "private";
  const ciRunner = body.ciRunner ?? env.DEFAULT_CI_RUNNER ?? "sandbox";

  let owner = body.owner?.trim() || "";
  let ownerId = "";

  if (ownerType === "user") {
    const username = principal.username?.trim();
    if (!username) return Response.json({ error: "Your Auth account needs a username before creating personal repositories." }, { status: 400 });
    owner ||= username;
    if (owner.toLowerCase() !== username.toLowerCase()) {
      return Response.json({ error: "You cannot create a repository for another user." }, { status: 403 });
    }
    owner = username;
    ownerId = principal.id;
  } else {
    const membership = principal.organizations.find((org) => org.slug.toLowerCase() === owner.toLowerCase());
    if (!membership || !orgCanCreate(membership.role)) {
      return Response.json({ error: "You must be an organization owner or admin to create repositories there." }, { status: 403 });
    }
    owner = membership.slug;
    ownerId = membership.id;
  }

  if (!name || !owner || !/^[A-Za-z0-9._-]+$/.test(name) || !/^[A-Za-z0-9._-]+$/.test(owner)) {
    return Response.json({ error: "invalid repository owner or name" }, { status: 400 });
  }
  if (name.length > 100 || name.startsWith(".") || name.toLowerCase().endsWith(".git") || name.includes("--")) {
    return Response.json({ error: "Repository names must be at most 100 characters, cannot start with '.', end with '.git', or contain '--'." }, { status: 400 });
  }
  if (RESERVED_OWNERS.has(owner.toLowerCase())) {
    return Response.json({ error: `'${owner}' is reserved and cannot own repositories.` }, { status: 400 });
  }
  if (ciRunner !== "sandbox" && ciRunner !== "container") {
    return Response.json({ error: "ciRunner must be sandbox or container" }, { status: 400 });
  }
  if (visibility !== "public" && visibility !== "private") {
    return Response.json({ error: "visibility must be public or private" }, { status: 400 });
  }
  const description = typeof body.description === "string" ? body.description.trim().slice(0, 350) : "";

  const existing = await env.DB.prepare(
    "SELECT id FROM repositories WHERE lower(owner_slug) = lower(?1) AND lower(name) = lower(?2)"
  ).bind(owner, name).first();
  if (existing) return Response.json({ error: "A repository with that name already exists." }, { status: 409 });

  const artifactName = `${owner.toLowerCase()}--${name.toLowerCase()}`;
  try {
    await env.ARTIFACTS.create(artifactName, {
      description,
      readOnly: false,
      setDefaultBranch: "main"
    });
  } catch (error) {
    if (isArtifactsError(error, "ALREADY_EXISTS")) {
      return Response.json({ error: "A repository with that name already exists." }, { status: 409 });
    }
    throw error;
  }

  try {
    const result = await env.DB.prepare(
      `INSERT INTO repositories
       (owner_type, owner_id, owner_slug, name, artifact_name, description, visibility, default_branch, ci_runner)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
       RETURNING *`
    ).bind(
      ownerType,
      ownerId,
      owner,
      name,
      artifactName,
      description,
      visibility,
      "main",
      ciRunner
    ).first<RepoRow>();

    return Response.json({
      repository: result,
      cloneUrl: cloneUrl(env, result!)
    }, { status: 201 });
  } catch (error) {
    await env.ARTIFACTS.delete(artifactName).catch(() => undefined);
    throw error;
  }
}

export async function listRepos(request: Request, env: Env): Promise<Response> {
  const principal = await authenticate(request, env);

  if (!principal) {
    const rows = await env.DB.prepare(
      `SELECT * FROM repositories WHERE visibility = 'public'
       ORDER BY updated_at DESC LIMIT 100`
    ).all<RepoRow>();
    return Response.json({ repositories: rows.results });
  }

  if (principal.roles.includes("admin") || principal.permissions.includes("*")) {
    const rows = await env.DB.prepare(
      "SELECT * FROM repositories ORDER BY updated_at DESC LIMIT 100"
    ).all<RepoRow>();
    return Response.json({ repositories: rows.results });
  }

  const orgIds = principal.organizations.map((org) => org.id);
  const params: string[] = [principal.id];
  let orgClause = "";
  if (orgIds.length) {
    const placeholders = orgIds.map((_, index) => `?${index + 2}`).join(",");
    orgClause = ` OR (r.owner_type = 'org' AND r.owner_id IN (${placeholders}))`;
    params.push(...orgIds);
  }

  const rows = await env.DB.prepare(
    `SELECT DISTINCT r.* FROM repositories r
     LEFT JOIN repository_access a ON a.repo_id = r.id
     WHERE r.visibility = 'public'
       OR (r.owner_type = 'user' AND r.owner_id = ?1)
       OR (a.subject_type = 'user' AND a.subject_id = ?1)
       ${orgClause}
     ORDER BY r.updated_at DESC LIMIT 100`
  ).bind(...params).all<RepoRow>();

  return Response.json({ repositories: rows.results });
}

export function forgeOrigin(env: Env): string {
  return (env.FORGE_ORIGIN || "https://git.inds.space").replace(/\/$/, "");
}

export function cloneUrl(env: Env, repo: RepoRow): string {
  return `${forgeOrigin(env)}/${repo.owner_slug}/${repo.name}.git`;
}

/**
 * Load a repository plus the caller's identity and effective permission.
 * Repositories the caller cannot read are reported as missing.
 */
export async function loadRepoContext(
  request: Request,
  env: Env,
  exec: ExecutionContext,
  owner: string,
  name: string
): Promise<RepoContext> {
  const repo = await findRepo(env, owner, name);
  if (!repo) throw fail(404, "Repository not found");
  const principal = await authenticate(request, env);
  const permission = await repoPermission(env, repo, principal);
  if (!hasPermission(repo, permission, "read")) throw fail(404, "Repository not found");
  return { request, env, exec, url: new URL(request.url), repo, principal, permission };
}

export async function getRepo(ctx: RepoContext): Promise<Response> {
  const { env, repo } = ctx;
  using artifact = await env.ARTIFACTS.get(repo.artifact_name);
  const info = await artifact.info();
  return json({
    repository: repo,
    permission: ctx.permission ?? (repo.visibility === "public" ? "read" : null),
    cloneUrl: cloneUrl(env, repo),
    empty: !info.lastPushAt,
    lastPushAt: info.lastPushAt,
  });
}

export async function updateRepo(ctx: RepoContext): Promise<Response> {
  requirePermission(ctx, "admin");
  const body = await readJson<{ description: string; visibility: string }>(ctx.request);
  const description = body.description === undefined ? ctx.repo.description : text(body.description, "description", 350);
  const visibility = body.visibility ?? ctx.repo.visibility;
  if (visibility !== "public" && visibility !== "private") throw fail(400, "visibility must be public or private");

  const repository = await ctx.env.DB.prepare(
    `UPDATE repositories SET description = ?1, visibility = ?2, updated_at = CURRENT_TIMESTAMP
     WHERE id = ?3 RETURNING *`
  ).bind(description, visibility, ctx.repo.id).first<RepoRow>();
  return json({ repository });
}

export async function deleteRepo(ctx: RepoContext): Promise<Response> {
  requirePermission(ctx, "admin");
  const body = await readJson<{ confirm: string }>(ctx.request);
  if (body.confirm !== `${ctx.repo.owner_slug}/${ctx.repo.name}`) {
    throw fail(400, `Confirm by sending {"confirm": "${ctx.repo.owner_slug}/${ctx.repo.name}"}`);
  }

  const runs = await ctx.env.DB.prepare("SELECT id FROM ci_runs WHERE repo_id = ?1").bind(ctx.repo.id).all<{ id: string }>();
  await ctx.env.DB.prepare("DELETE FROM repositories WHERE id = ?1").bind(ctx.repo.id).run();
  await ctx.env.ARTIFACTS.delete(ctx.repo.artifact_name).catch((error) => {
    console.error("artifact delete failed", ctx.repo.artifact_name, error);
  });
  ctx.exec.waitUntil(deleteCiObjects(ctx.env, runs.results.map((run) => run.id)));
  return noContent();
}

async function deleteCiObjects(env: Env, runIds: string[]): Promise<void> {
  for (const runId of runIds) {
    let cursor: string | undefined;
    do {
      const page = await env.CI_STORAGE.list({ prefix: `runs/${runId}/`, cursor });
      if (page.objects.length) await env.CI_STORAGE.delete(page.objects.map((object) => object.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
}
