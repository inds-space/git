import { authenticate, credentialFromRequest, requireUser } from "./auth.ts";
import { fail, json, noContent, pageParams } from "./http.ts";
import type { AuthPrincipal, Env, RepoContext, RepoRow } from "./types.ts";

export interface ProfileRow {
  id: string;
  type: "user" | "org";
  slug: string;
  name: string;
  avatar_url: string | null;
  updated_at: string;
}

const remembered = new Map<string, number>();

/**
 * Cache public profile data for the caller and their organizations, so owner
 * pages and author avatars work without asking Auth. Throttled per isolate.
 */
export function rememberPrincipal(env: Env, exec: ExecutionContext, principal: AuthPrincipal | null): void {
  if (!principal || principal.authType === "repo_token") return;
  const key = principal.id + ":" + (principal.username ?? "") + ":" + principal.organizations.map((org) => org.slug).join(",");
  const last = remembered.get(key) ?? 0;
  if (Date.now() - last < 10 * 60_000) return;
  remembered.set(key, Date.now());

  const entries: Array<{ id: string; type: "user" | "org"; slug: string; name: string; avatar: string | null }> = [];
  if (principal.username) entries.push({ id: principal.id, type: "user", slug: principal.username, name: principal.name, avatar: principal.image ?? null });
  for (const org of principal.organizations) entries.push({ id: org.id, type: "org", slug: org.slug, name: org.name, avatar: null });
  if (!entries.length) return;

  exec.waitUntil(env.DB.batch(entries.flatMap((entry) => [
    // A slug that moved to another account (renamed user) releases the old row.
    env.DB.prepare("DELETE FROM profiles WHERE slug = ?1 AND id != ?2").bind(entry.slug, entry.id),
    env.DB.prepare(
      `INSERT INTO profiles (id, type, slug, name, avatar_url) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(id) DO UPDATE SET slug = excluded.slug, name = excluded.name,
         avatar_url = COALESCE(excluded.avatar_url, profiles.avatar_url), updated_at = CURRENT_TIMESTAMP
       WHERE profiles.slug != excluded.slug OR profiles.name != excluded.name
         OR COALESCE(profiles.avatar_url, '') != COALESCE(excluded.avatar_url, profiles.avatar_url, '')`
    ).bind(entry.id, entry.type, entry.slug, entry.name, entry.avatar),
  ])).catch((error) => console.error("profile cache failed", error)));
}

/**
 * SQL condition (on alias r) for repositories the caller can see, and its
 * parameters, numbered from `start`. Workspaces are never listed.
 */
export function visibleRepos(principal: AuthPrincipal | null, start: number): { sql: string; params: Array<string | number> } {
  if (!principal) return { sql: "(r.kind = 'repo' AND r.visibility = 'public')", params: [] };
  if (principal.authType === "repo_token") {
    const ids = [...(principal.token?.repoIds ?? []), ...(principal.token?.readRepoIds ?? [])];
    const placeholders = ids.map((_, i) => `?${start + i}`).join(",");
    return {
      sql: `(r.kind = 'repo' AND (r.visibility = 'public'${ids.length ? ` OR r.id IN (${placeholders})` : ""}))`,
      params: ids,
    };
  }
  if (principal.roles.includes("admin") || principal.permissions.includes("*")) return { sql: "(r.kind = 'repo')", params: [] };

  const params: Array<string | number> = [principal.id];
  const orgIds = principal.organizations.map((org) => org.id);
  const orgClause = orgIds.length
    ? ` OR (r.owner_type = 'org' AND r.owner_id IN (${orgIds.map((_, i) => `?${start + 1 + i}`).join(",")}))`
    : "";
  params.push(...orgIds);
  return {
    sql: `(r.kind = 'repo' AND (r.visibility = 'public'
      OR (r.owner_type = 'user' AND r.owner_id = ?${start})
      OR EXISTS (SELECT 1 FROM repository_access a WHERE a.repo_id = r.id AND a.subject_type = 'user' AND a.subject_id = ?${start})
      ${orgClause}))`,
    params,
  };
}

export async function findProfile(env: Env, slug: string): Promise<ProfileRow | null> {
  return env.DB.prepare("SELECT * FROM profiles WHERE slug = ?1").bind(slug).first<ProfileRow>();
}

/** Owner page: profile plus the repositories the caller can see. */
export async function getOwner(request: Request, env: Env, slug: string): Promise<Response> {
  const url = new URL(request.url);
  const principal = await authenticate(request, env);
  const profile = await findProfile(env, slug);
  const visible = visibleRepos(principal, 2);
  const { page, perPage, offset } = pageParams(url, 30, 100);
  const repos = await env.DB.prepare(
    `SELECT r.* FROM repositories r WHERE lower(r.owner_slug) = lower(?1) AND ${visible.sql}
     ORDER BY r.updated_at DESC LIMIT ${perPage + 1} OFFSET ${offset}`
  ).bind(slug, ...visible.params).all<RepoRow>();
  if (!profile && !repos.results.length) throw fail(404, "Unknown user or organization");

  let starred = 0;
  if (profile?.type === "user") {
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM stars WHERE user_id = ?1").bind(profile.id).first<{ n: number }>();
    starred = count?.n ?? 0;
  }
  return json({
    owner: profile ?? { id: null, type: repos.results[0].owner_type, slug: repos.results[0].owner_slug, name: repos.results[0].owner_slug, avatar_url: null },
    repositories: repos.results.slice(0, perPage),
    page,
    hasMore: repos.results.length > perPage,
    starredCount: starred,
  });
}

export async function starredRepos(request: Request, env: Env, slug: string): Promise<Response> {
  const principal = await authenticate(request, env);
  const profile = await findProfile(env, slug);
  if (!profile || profile.type !== "user") throw fail(404, "Unknown user");
  const visible = visibleRepos(principal, 2);
  const rows = await env.DB.prepare(
    `SELECT r.* FROM stars s JOIN repositories r ON r.id = s.repo_id
     WHERE s.user_id = ?1 AND ${visible.sql} ORDER BY s.created_at DESC LIMIT 200`
  ).bind(profile.id, ...visible.params).all<RepoRow>();
  return json({ repositories: rows.results });
}

export async function starStatus(ctx: RepoContext): Promise<Response> {
  const starred = ctx.principal
    ? !!(await ctx.env.DB.prepare("SELECT 1 FROM stars WHERE user_id = ?1 AND repo_id = ?2").bind(ctx.principal.id, ctx.repo.id).first())
    : false;
  return json({ starred, count: ctx.repo.star_count });
}

export async function star(ctx: RepoContext): Promise<Response> {
  const principal = await requireUser(ctx.request, ctx.env);
  await ctx.env.DB.batch([
    ctx.env.DB.prepare("INSERT OR IGNORE INTO stars (user_id, repo_id) VALUES (?1, ?2)").bind(principal.id, ctx.repo.id),
    ctx.env.DB.prepare("UPDATE repositories SET star_count = (SELECT COUNT(*) FROM stars WHERE repo_id = ?1) WHERE id = ?1").bind(ctx.repo.id),
  ]);
  return noContent();
}

export async function unstar(ctx: RepoContext): Promise<Response> {
  const principal = await requireUser(ctx.request, ctx.env);
  await ctx.env.DB.batch([
    ctx.env.DB.prepare("DELETE FROM stars WHERE user_id = ?1 AND repo_id = ?2").bind(principal.id, ctx.repo.id),
    ctx.env.DB.prepare("UPDATE repositories SET star_count = (SELECT COUNT(*) FROM stars WHERE repo_id = ?1) WHERE id = ?1").bind(ctx.repo.id),
  ]);
  return noContent();
}

export async function stargazers(ctx: RepoContext): Promise<Response> {
  const rows = await ctx.env.DB.prepare(
    `SELECT p.slug, p.name, p.avatar_url, s.created_at FROM stars s JOIN profiles p ON p.id = s.user_id
     WHERE s.repo_id = ?1 ORDER BY s.created_at DESC LIMIT 200`
  ).bind(ctx.repo.id).all();
  return json({ stargazers: rows.results });
}

export interface PublicUser {
  id: string;
  username: string | null;
  name: string;
  image: string | null;
}

/** Resolve usernames to Auth user ids, as the caller. */
export async function lookupUsers(request: Request, env: Env, usernames: string[]): Promise<PublicUser[]> {
  if (!usernames.length) return [];
  if (env.ENVIRONMENT === "test" && env.TEST_PRINCIPALS) {
    const principals = Object.values(JSON.parse(env.TEST_PRINCIPALS) as Record<string, Partial<AuthPrincipal>>);
    const wanted = usernames.map((name) => name.toLowerCase());
    const seen = new Set<string>();
    return principals
      .filter((p) => p.username && wanted.includes(p.username.toLowerCase()) && !seen.has(p.id!) && seen.add(p.id!))
      .map((p) => ({ id: p.id!, username: p.username!, name: p.name ?? p.username!, image: null }));
  }
  const headers = new Headers({ accept: "application/json" });
  for (const name of ["cookie", "authorization", "x-api-key"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (!credentialFromRequest(request) && !request.headers.get("cookie")) return [];
  const origin = (env.AUTH_ORIGIN || "https://auth.inds.space").replace(/\/$/, "");
  const response = await fetch(`${origin}/api/machine/users?usernames=${encodeURIComponent(usernames.join(","))}`, { headers });
  if (!response.ok) throw fail(502, "Could not look up users");
  return ((await response.json()) as { users: PublicUser[] }).users;
}
