import { authenticate, displayName, hasPermission, isOrgAdmin, isPlatformAdmin, repoPermission, requirePermission, requireUser } from "./auth.ts";
import { branchRef, isArtifactsError, openRemote } from "./artifacts.ts";
import { applyChanges, buildCommit } from "./commits.ts";
import { pushRefs } from "./gitproto.ts";
import { fail, json, noContent, pageParams, readJson, text } from "./http.ts";
import { ZERO_SHA } from "./objects.ts";
import { visibleRepos } from "./profiles.ts";
import { deleteVectors, repoVectorIds } from "./search/index.ts";
import type { AuthPrincipal, Env, RepoContext, RepoRow } from "./types.ts";

// Owner segments that collide with Worker routes or app pages.
const RESERVED_OWNERS = new Set(["api", "mcp", "health", ".well-known", "new", "explore", "search", "settings", "docs", "assets"]);
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function forgeOrigin(env: Env): string {
  return (env.FORGE_ORIGIN || "https://git.inds.space").replace(/\/$/, "");
}

export function cloneUrl(env: Env, repo: Pick<RepoRow, "owner_slug" | "name">): string {
  return `${forgeOrigin(env)}/${repo.owner_slug}/${repo.name}.git`;
}

export function repoPath(repo: Pick<RepoRow, "owner_slug" | "name">): string {
  return `${repo.owner_slug}/${repo.name}`;
}

/** Look up a repository by its public name, following rename/transfer redirects. */
export async function findRepo(env: Env, owner: string, name: string): Promise<RepoRow | null> {
  const direct = await env.DB.prepare(
    "SELECT * FROM repositories WHERE lower(owner_slug) = lower(?1) AND lower(name) = lower(?2)"
  ).bind(owner, name).first<RepoRow>();
  if (direct) return direct;
  return env.DB.prepare(
    `SELECT r.* FROM repository_redirects d JOIN repositories r ON r.id = d.repo_id
     WHERE d.owner_slug = ?1 AND d.name = ?2`
  ).bind(owner, name).first<RepoRow>();
}

export async function findRepoById(env: Env, id: number): Promise<RepoRow | null> {
  return env.DB.prepare("SELECT * FROM repositories WHERE id = ?1").bind(id).first<RepoRow>();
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
  const principal = await authenticate(request, env, exec);
  const permission = await repoPermission(env, repo, principal);
  if (!hasPermission(repo, permission, "read")) throw fail(404, "Repository not found");
  return { request, env, exec, url: new URL(request.url), repo, principal, permission };
}

/** Physical Artifacts name: random, so renames and transfers never touch storage. */
export function newArtifactName(): string {
  return "r-" + crypto.randomUUID().replace(/-/g, "").slice(0, 24);
}

/** Resolve where the caller may create a repository. */
export function resolveOwner(principal: AuthPrincipal, ownerType: unknown, owner: unknown): { type: "user" | "org"; id: string; slug: string } {
  if (principal.authType === "repo_token") throw fail(403, "This credential cannot create repositories");
  const type = ownerType === "org" ? "org" : "user";
  const requested = typeof owner === "string" ? owner.trim() : "";
  if (type === "user") {
    const username = principal.username?.trim();
    if (!username) throw fail(400, "Your Auth account needs a username before creating personal repositories.");
    if (requested && requested.toLowerCase() !== username.toLowerCase()) throw fail(403, "You cannot create a repository for another user.");
    return { type, id: principal.id, slug: username };
  }
  const membership = principal.organizations.find((org) => org.slug.toLowerCase() === requested.toLowerCase());
  if (!membership || !(isOrgAdmin(principal, membership.id) || isPlatformAdmin(principal))) {
    throw fail(403, "You must be an organization owner or admin to create repositories there.");
  }
  return { type, id: membership.id, slug: membership.slug };
}

function validateName(name: unknown): string {
  const value = typeof name === "string" ? name.trim() : "";
  if (!NAME.test(value) || value.toLowerCase().endsWith(".git") || value.includes("--")) {
    throw fail(400, "Repository names use letters, digits, '.', '_' and '-' (max 100), must not end with '.git' or contain '--'.");
  }
  return value;
}

async function ensureNameFree(env: Env, ownerSlug: string, name: string, exceptId?: number): Promise<void> {
  if (RESERVED_OWNERS.has(ownerSlug.toLowerCase())) throw fail(400, `'${ownerSlug}' is reserved and cannot own repositories.`);
  const existing = await env.DB.prepare(
    "SELECT id FROM repositories WHERE lower(owner_slug) = lower(?1) AND lower(name) = lower(?2)"
  ).bind(ownerSlug, name).first<{ id: number }>();
  if (existing && existing.id !== exceptId) throw fail(409, "A repository with that name already exists.");
}

async function insertRepo(env: Env, values: {
  owner: { type: "user" | "org"; id: string; slug: string };
  name: string;
  artifactName: string;
  description: string;
  visibility: "public" | "private";
  defaultBranch: string;
  kind?: "repo" | "workspace";
  parentId?: number | null;
  sourceUrl?: string | null;
}): Promise<RepoRow> {
  // A redirect left behind by an earlier rename must not shadow the new repository.
  await env.DB.prepare("DELETE FROM repository_redirects WHERE owner_slug = ?1 AND name = ?2").bind(values.owner.slug, values.name).run();
  const row = await env.DB.prepare(
    `INSERT INTO repositories
       (owner_type, owner_id, owner_slug, name, artifact_name, description, visibility, default_branch, kind, parent_id, source_url)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11) RETURNING *`
  ).bind(
    values.owner.type, values.owner.id, values.owner.slug, values.name, values.artifactName, values.description,
    values.visibility, values.defaultBranch, values.kind ?? "repo", values.parentId ?? null, values.sourceUrl ?? null,
  ).first<RepoRow>();
  return row!;
}

function readVisibility(value: unknown, fallback: "public" | "private" = "private"): "public" | "private" {
  const visibility = value ?? fallback;
  if (visibility !== "public" && visibility !== "private") throw fail(400, "visibility must be public or private");
  return visibility;
}

function authorIdentity(principal: AuthPrincipal) {
  return { name: displayName(principal), email: principal.email || `${principal.id}@users.noreply.inds.space` };
}

export async function createRepo(request: Request, env: Env): Promise<Response> {
  const principal = await requireUser(request, env);
  const body = await readJson<{ name: string; owner: string; ownerType: string; description: string; visibility: string; readme: boolean; defaultBranch: string }>(request);
  const owner = resolveOwner(principal, body.ownerType, body.owner);
  const name = validateName(body.name);
  const description = text(body.description, "description", 350);
  const visibility = readVisibility(body.visibility);
  const defaultBranch = typeof body.defaultBranch === "string" && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(body.defaultBranch) ? body.defaultBranch : "main";
  await ensureNameFree(env, owner.slug, name);

  const artifactName = newArtifactName();
  await env.ARTIFACTS.create(artifactName, { description, readOnly: false, setDefaultBranch: defaultBranch });
  let repo: RepoRow;
  try {
    repo = await insertRepo(env, { owner, name, artifactName, description, visibility, defaultBranch });
  } catch (error) {
    await env.ARTIFACTS.delete(artifactName).catch(() => undefined);
    throw error;
  }

  if (body.readme) {
    const content = new TextEncoder().encode(`# ${name}\n${description ? `\n${description}\n` : ""}`);
    const { tree, objects } = await applyChanges({ readTree: async () => [] }, null, [{ path: "README.md", content }]);
    const commit = await buildCommit({ tree, parents: [], author: authorIdentity(principal), message: "Initial commit", objects });
    const remote = await openRemote(env, repo, "write");
    const pushed = await pushRefs(remote, [{ ref: branchRef(defaultBranch), old: ZERO_SHA, new: commit.sha }], commit.pack);
    if (!pushed.ok) console.error("initial README push failed", pushed);
    else await env.DB.prepare("UPDATE repositories SET pushed_at = CURRENT_TIMESTAMP WHERE id = ?1").bind(repo.id).run();
  }

  return json({ repository: repo, cloneUrl: cloneUrl(env, repo) }, { status: 201 });
}

/** One-time import of a public Git repository by URL. */
export async function importRepo(request: Request, env: Env): Promise<Response> {
  const principal = await requireUser(request, env);
  const body = await readJson<{ url: string; branch: string; name: string; owner: string; ownerType: string; description: string; visibility: string }>(request);
  const owner = resolveOwner(principal, body.ownerType, body.owner);
  const source = text(body.url, "url", 500, { required: true });
  let parsed: URL;
  try {
    parsed = new URL(source);
  } catch {
    throw fail(400, "url must be an https:// Git URL");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw fail(400, "url must be a public https:// Git URL without credentials");
  const name = validateName(body.name ?? parsed.pathname.split("/").pop()?.replace(/\.git$/, ""));
  const branch = typeof body.branch === "string" && body.branch ? body.branch : undefined;
  const description = text(body.description, "description", 350);
  const visibility = readVisibility(body.visibility);
  await ensureNameFree(env, owner.slug, name);

  const artifactName = newArtifactName();
  let created: ArtifactsCreateRepoResult;
  try {
    created = await env.ARTIFACTS.import({
      source: { url: parsed.toString(), ...(branch ? { branch } : {}) },
      target: { name: artifactName, opts: { description } },
    });
  } catch (error) {
    for (const [code, status, message] of [
      ["REMOTE_AUTH_REQUIRED", 422, "That repository needs credentials; only public repositories can be imported"],
      ["NOT_FOUND", 422, "No repository found at that URL"],
      ["INVALID_URL", 422, "That URL is not a Git repository"],
      ["UPSTREAM_UNAVAILABLE", 502, "The source server could not be reached"],
      ["MEMORY_LIMIT", 422, "That repository is too large to import"],
    ] as const) {
      if (isArtifactsError(error, code)) throw fail(status, message);
    }
    throw error;
  }
  try {
    const repo = await insertRepo(env, {
      owner, name, artifactName, description, visibility,
      defaultBranch: created.defaultBranch || branch || "main", sourceUrl: parsed.toString(),
    });
    await env.DB.prepare("UPDATE repositories SET pushed_at = CURRENT_TIMESTAMP WHERE id = ?1").bind(repo.id).run();
    return json({ repository: repo, cloneUrl: cloneUrl(env, repo) }, { status: 201 });
  } catch (error) {
    await env.ARTIFACTS.delete(artifactName).catch(() => undefined);
    throw error;
  }
}

/** Fork into a namespace the caller controls. Forks keep the source's visibility. */
export async function forkRepo(ctx: RepoContext): Promise<Response> {
  const principal = await requireUser(ctx.request, ctx.env);
  const body = await readJson<{ owner: string; ownerType: string; name: string; defaultBranchOnly: boolean }>(ctx.request);
  const owner = resolveOwner(principal, body.ownerType, body.owner ?? principal.username);
  const name = validateName(body.name ?? ctx.repo.name);
  await ensureNameFree(ctx.env, owner.slug, name);
  const fork = await createFork(ctx.env, ctx.repo, { owner, name, defaultBranchOnly: body.defaultBranchOnly === true });
  return json({ repository: fork, cloneUrl: cloneUrl(ctx.env, fork) }, { status: 201 });
}

export async function createFork(env: Env, source: RepoRow, options: {
  owner: { type: "user" | "org"; id: string; slug: string };
  name: string;
  kind?: "repo" | "workspace";
  defaultBranchOnly?: boolean;
}): Promise<RepoRow> {
  const artifactName = newArtifactName();
  {
    using artifact = await env.ARTIFACTS.get(source.artifact_name);
    await artifact.fork(artifactName, { description: source.description, defaultBranchOnly: options.defaultBranchOnly ?? false });
  }
  try {
    const fork = await insertRepo(env, {
      owner: options.owner,
      name: options.name,
      artifactName,
      description: source.description,
      visibility: source.visibility,
      defaultBranch: source.default_branch,
      kind: options.kind ?? "repo",
      parentId: source.id,
    });
    await env.DB.batch([
      // LFS content is shared by hash; the fork may read what its parent stored.
      env.DB.prepare("INSERT OR IGNORE INTO lfs_objects (repo_id, oid, size) SELECT ?1, oid, size FROM lfs_objects WHERE repo_id = ?2").bind(fork.id, source.id),
      env.DB.prepare("UPDATE repositories SET fork_count = (SELECT COUNT(*) FROM repositories WHERE parent_id = ?1 AND kind = 'repo') WHERE id = ?1").bind(source.id),
    ]);
    return fork;
  } catch (error) {
    await env.ARTIFACTS.delete(artifactName).catch(() => undefined);
    throw error;
  }
}

export async function listForks(ctx: RepoContext): Promise<Response> {
  const visible = visibleRepos(ctx.principal, 2);
  const rows = await ctx.env.DB.prepare(
    `SELECT r.* FROM repositories r WHERE r.parent_id = ?1 AND ${visible.sql} ORDER BY r.created_at DESC LIMIT 200`
  ).bind(ctx.repo.id, ...visible.params).all<RepoRow>();
  return json({ repositories: rows.results });
}

export async function listRepos(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const principal = await authenticate(request, env);
  const { page, perPage, offset } = pageParams(url, 30, 100);
  const visible = visibleRepos(principal, 1);
  const query = (url.searchParams.get("q") || "").trim().slice(0, 100);
  const params: Array<string | number> = [...visible.params];
  let filter = "";
  if (query) {
    params.push(`%${query.replace(/[\\%_]/g, (c) => "\\" + c)}%`);
    filter = ` AND (r.name LIKE ?${params.length} ESCAPE '\\' OR r.description LIKE ?${params.length} ESCAPE '\\')`;
  }
  const sort = url.searchParams.get("sort") === "stars" ? "r.star_count DESC, r.updated_at DESC" : "r.updated_at DESC";
  const rows = await env.DB.prepare(
    `SELECT r.* FROM repositories r WHERE ${visible.sql}${filter} ORDER BY ${sort} LIMIT ${perPage + 1} OFFSET ${offset}`
  ).bind(...params).all<RepoRow>();
  return json({ repositories: rows.results.slice(0, perPage), page, hasMore: rows.results.length > perPage });
}

export async function getRepo(ctx: RepoContext): Promise<Response> {
  const { env, repo } = ctx;
  let lastPushAt: string | null = repo.pushed_at;
  let state: "ready" | "forking" | "importing" = "ready";
  try {
    using artifact = await env.ARTIFACTS.get(repo.artifact_name);
    lastPushAt = (await artifact.info()).lastPushAt ?? lastPushAt;
  } catch (error) {
    if (isArtifactsError(error, "FORK_IN_PROGRESS")) state = "forking";
    else if (isArtifactsError(error, "IMPORT_IN_PROGRESS") || isArtifactsError(error, "CREATE_IN_PROGRESS")) state = "importing";
    else throw error;
  }
  const parent = repo.parent_id
    ? await env.DB.prepare("SELECT owner_slug, name, visibility, kind FROM repositories WHERE id = ?1").bind(repo.parent_id).first<RepoRow>()
    : null;
  const starred = ctx.principal
    ? !!(await env.DB.prepare("SELECT 1 FROM stars WHERE user_id = ?1 AND repo_id = ?2").bind(ctx.principal.id, repo.id).first())
    : false;
  return json({
    repository: repo,
    permission: ctx.permission ?? (repo.visibility === "public" ? "read" : null),
    cloneUrl: cloneUrl(env, repo),
    empty: !lastPushAt,
    state,
    parent: parent ? { fullName: repoPath(parent), visibility: parent.visibility } : null,
    viewer: { starred },
  });
}

/**
 * Admin settings: description, visibility, default branch, archive, rename
 * (`name`) and transfer (`owner` + `ownerType`). Old names keep redirecting.
 */
export async function updateRepo(ctx: RepoContext): Promise<Response> {
  const principal = ctx.principal;
  if (!principal) throw fail(401, "Sign in required");
  if (!hasPermission(ctx.repo, ctx.permission, "admin")) throw fail(403, "admin access to this repository is required");
  const body = await readJson<{ description: string; visibility: string; defaultBranch: string; archived: boolean; name: string; owner: string; ownerType: string }>(ctx.request);
  const repo = ctx.repo;
  if (repo.archived && body.archived !== false) {
    const onlyArchiveField = Object.keys(body).every((key) => key === "archived");
    if (!onlyArchiveField) throw fail(409, "Unarchive the repository before changing its settings");
  }

  const description = body.description === undefined ? repo.description : text(body.description, "description", 350);
  const visibility = readVisibility(body.visibility, repo.visibility);
  const archived = body.archived === undefined ? repo.archived : body.archived ? 1 : 0;

  let defaultBranch = repo.default_branch;
  if (body.defaultBranch !== undefined && body.defaultBranch !== repo.default_branch) {
    const { readRefs } = await import("./artifacts.ts");
    const refs = await readRefs(ctx.env, repo);
    if (typeof body.defaultBranch !== "string" || !refs.refs.has(branchRef(body.defaultBranch))) throw fail(422, "That branch does not exist");
    defaultBranch = body.defaultBranch;
  }

  let name = repo.name;
  let owner = { type: repo.owner_type, id: repo.owner_id, slug: repo.owner_slug } as { type: "user" | "org"; id: string; slug: string };
  if (body.name !== undefined && body.name !== repo.name) name = validateName(body.name);
  if (body.owner !== undefined && body.owner.toLowerCase() !== repo.owner_slug.toLowerCase()) {
    if (principal.authType === "repo_token") throw fail(403, "This credential cannot transfer repositories");
    owner = resolveOwner(principal, body.ownerType ?? "user", body.owner);
  }
  const moved = name !== repo.name || owner.slug !== repo.owner_slug;
  if (moved) await ensureNameFree(ctx.env, owner.slug, name, repo.id);

  const statements = [
    ctx.env.DB.prepare(
      `UPDATE repositories SET description = ?1, visibility = ?2, archived = ?3, default_branch = ?4,
         name = ?5, owner_type = ?6, owner_id = ?7, owner_slug = ?8, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?9`
    ).bind(description, visibility, archived, defaultBranch, name, owner.type, owner.id, owner.slug, repo.id),
  ];
  if (moved) {
    statements.unshift(ctx.env.DB.prepare("DELETE FROM repository_redirects WHERE owner_slug = ?1 AND name = ?2").bind(owner.slug, name));
    statements.push(ctx.env.DB.prepare(
      "INSERT OR REPLACE INTO repository_redirects (owner_slug, name, repo_id) VALUES (?1, ?2, ?3)"
    ).bind(repo.owner_slug, repo.name, repo.id));
    // Collaborators of a personal repository moving into an org keep their access; the new owner gets it implicitly.
  }
  await ctx.env.DB.batch(statements);
  const repository = await findRepoById(ctx.env, repo.id);
  return json({ repository, cloneUrl: cloneUrl(ctx.env, repository!) });
}

export async function deleteRepo(ctx: RepoContext): Promise<Response> {
  requirePermission(ctx, "admin");
  const body = await readJson<{ confirm: string }>(ctx.request);
  if (body.confirm !== repoPath(ctx.repo)) {
    throw fail(400, `Confirm by sending {"confirm": "${repoPath(ctx.repo)}"}`);
  }
  await deleteRepository(ctx.env, ctx.exec, ctx.repo);
  return noContent();
}

/** Remove a repository, its agent workspaces, Git data and stored assets. */
export async function deleteRepository(env: Env, exec: ExecutionContext, repo: RepoRow): Promise<void> {
  const workspaces = await env.DB.prepare(
    "SELECT id, artifact_name FROM repositories WHERE parent_id = ?1 AND kind = 'workspace'"
  ).bind(repo.id).all<{ id: number; artifact_name: string }>();
  const doomed = [repo, ...workspaces.results];
  // Vector ids derive from the search rows the delete cascades away.
  const vectorIds = await repoVectorIds(env, repo.id);
  await env.DB.batch([
    ...workspaces.results.map((ws) => env.DB.prepare("DELETE FROM repositories WHERE id = ?1").bind(ws.id)),
    env.DB.prepare("DELETE FROM code_fts WHERE repo_id = ?1").bind(repo.id),
    env.DB.prepare("DELETE FROM repositories WHERE id = ?1").bind(repo.id),
    ...(repo.parent_id
      ? [env.DB.prepare("UPDATE repositories SET fork_count = (SELECT COUNT(*) FROM repositories WHERE parent_id = ?1 AND kind = 'repo') WHERE id = ?1").bind(repo.parent_id)]
      : []),
  ]);
  exec.waitUntil((async () => {
    for (const item of doomed) await env.ARTIFACTS.delete(item.artifact_name).catch((error) => console.error("artifact delete failed", item.artifact_name, error));
    let cursor: string | undefined;
    do {
      const page = await env.STORAGE.list({ prefix: `releases/${repo.id}/`, cursor });
      if (page.objects.length) await env.STORAGE.delete(page.objects.map((object) => object.key));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    await deleteVectors(env, vectorIds).catch((error) => console.error("vector cleanup failed", error));
  })());
}
