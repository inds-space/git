import { canAccessRepo, authenticate, requireAuth } from "./auth";
import type { CiRunner, Env, RepoRow } from "./types";

export async function findRepo(env: Env, owner: string, name: string): Promise<RepoRow | null> {
  return env.DB.prepare(
    "SELECT * FROM repositories WHERE owner_slug = ?1 AND name = ?2"
  ).bind(owner, name).first<RepoRow>();
}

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

  const artifactName = `${owner.toLowerCase()}--${name.toLowerCase()}`;
  await env.ARTIFACTS.create(artifactName, {
    description: body.description ?? "",
    readOnly: false,
    setDefaultBranch: "main"
  });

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
      body.description ?? "",
      visibility,
      "main",
      ciRunner
    ).first<RepoRow>();

    return Response.json({
      repository: result,
      cloneUrl: `https://git.inds.space/${owner}/${name}.git`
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
  const params: unknown[] = [principal.id];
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

export async function getRepo(request: Request, env: Env, owner: string, name: string): Promise<Response> {
  const repo = await findRepo(env, owner, name);
  if (!repo) return new Response("Not Found", { status: 404 });

  const principal = await authenticate(request, env);
  if (!(await canAccessRepo(env, repo, principal, "read"))) {
    return new Response("Not Found", { status: 404 });
  }

  using artifact = await env.ARTIFACTS.get(repo.artifact_name);
  const info = await artifact.info();
  return Response.json({ repository: repo, artifact: info });
}
