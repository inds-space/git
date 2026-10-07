import { requirePermission } from "./auth.ts";
import { fail, json, noContent, readJson, text } from "./http.ts";
import { lookupUsers } from "./profiles.ts";
import { mintRepoToken, type RepoTokenRow } from "./tokens.ts";
import type { Permission, RepoContext } from "./types.ts";

// Repository access managed by repository admins: collaborators (people,
// resolved through Auth) and deploy keys (machine credentials for one repo).

const PERMISSIONS: Permission[] = ["read", "write", "admin"];

export async function listCollaborators(ctx: RepoContext): Promise<Response> {
  requirePermission(ctx, "admin");
  const rows = await ctx.env.DB.prepare(
    `SELECT a.subject_id AS id, a.permission, p.slug AS username, p.name, p.avatar_url
     FROM repository_access a LEFT JOIN profiles p ON p.id = a.subject_id
     WHERE a.repo_id = ?1 AND a.subject_type = 'user' ORDER BY p.slug`
  ).bind(ctx.repo.id).all();
  return json({ collaborators: rows.results });
}

/** Add or change a collaborator by username. */
export async function putCollaborator(ctx: RepoContext, username: string): Promise<Response> {
  requirePermission(ctx, "admin");
  const body = await readJson<{ permission: Permission }>(ctx.request);
  const permission = body.permission ?? "write";
  if (!PERMISSIONS.includes(permission)) throw fail(400, "permission must be read, write or admin");

  const [user] = await lookupUsers(ctx.request, ctx.env, [username]);
  if (!user) throw fail(404, `No user named ${username}`);
  if (ctx.repo.owner_type === "user" && ctx.repo.owner_id === user.id) throw fail(400, "The owner already has full access");

  await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      `INSERT INTO repository_access (repo_id, subject_type, subject_id, permission) VALUES (?1, 'user', ?2, ?3)
       ON CONFLICT(repo_id, subject_type, subject_id) DO UPDATE SET permission = excluded.permission`
    ).bind(ctx.repo.id, user.id, permission),
    ...(user.username ? [
      ctx.env.DB.prepare("DELETE FROM profiles WHERE slug = ?1 AND id != ?2").bind(user.username, user.id),
      ctx.env.DB.prepare(
        `INSERT INTO profiles (id, type, slug, name, avatar_url) VALUES (?1, 'user', ?2, ?3, ?4)
         ON CONFLICT(id) DO UPDATE SET slug = excluded.slug, name = excluded.name, avatar_url = excluded.avatar_url`
      ).bind(user.id, user.username, user.name, user.image),
    ] : []),
  ]);
  return json({ collaborator: { id: user.id, username: user.username, name: user.name, avatar_url: user.image, permission } });
}

export async function deleteCollaborator(ctx: RepoContext, username: string): Promise<Response> {
  requirePermission(ctx, "admin");
  const result = await ctx.env.DB.prepare(
    `DELETE FROM repository_access WHERE repo_id = ?1 AND subject_type = 'user'
       AND subject_id IN (SELECT id FROM profiles WHERE slug = ?2 UNION SELECT ?2)`
  ).bind(ctx.repo.id, username).run();
  if (!result.meta.changes) throw fail(404, "Not a collaborator");
  return noContent();
}

function deployKeyJson(row: RepoTokenRow) {
  return {
    id: row.id,
    title: row.title,
    permission: row.permission,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

export async function listDeployKeys(ctx: RepoContext): Promise<Response> {
  requirePermission(ctx, "admin");
  const rows = await ctx.env.DB.prepare(
    `SELECT id, kind, repo_id, read_repo_id, permission, branches, title, agent, workspace_id, created_by, created_at, expires_at, last_used_at
     FROM repo_tokens WHERE repo_id = ?1 AND kind = 'deploy_key' ORDER BY created_at DESC`
  ).bind(ctx.repo.id).all<RepoTokenRow>();
  return json({ keys: rows.results.map(deployKeyJson) });
}

/**
 * A deploy key is a long-lived Git credential for this repository only, not
 * tied to a person. The secret is returned once.
 */
export async function createDeployKey(ctx: RepoContext): Promise<Response> {
  const principal = requirePermission(ctx, "admin");
  const body = await readJson<{ title: string; permission: string }>(ctx.request);
  const title = text(body.title, "title", 100, { required: true });
  const permission = body.permission ?? "read";
  if (permission !== "read" && permission !== "write") throw fail(400, "permission must be read or write");
  const count = await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM repo_tokens WHERE repo_id = ?1 AND kind = 'deploy_key'")
    .bind(ctx.repo.id).first<{ n: number }>();
  if ((count?.n ?? 0) >= 50) throw fail(400, "A repository can have at most 50 deploy keys");
  const { token, row } = await mintRepoToken(ctx.env, { kind: "deploy_key", repoId: ctx.repo.id, permission, title, createdBy: principal.id });
  return json({ key: deployKeyJson(row), token }, { status: 201 });
}

export async function deleteDeployKey(ctx: RepoContext, id: string): Promise<Response> {
  requirePermission(ctx, "admin");
  const result = await ctx.env.DB.prepare("DELETE FROM repo_tokens WHERE id = ?1 AND repo_id = ?2 AND kind = 'deploy_key'")
    .bind(id, ctx.repo.id).run();
  if (!result.meta.changes) throw fail(404, "Unknown deploy key");
  return noContent();
}
