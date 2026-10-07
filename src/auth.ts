import { fail } from "./http.ts";
import { principalFromRepoToken, REPO_TOKEN_PREFIX } from "./tokens.ts";
import { ALL_AREAS, type Area, type AuthPrincipal, type Env, type Permission, type RepoContext, type RepoRow, type TokenGrant } from "./types.ts";

const rank: Record<Permission, number> = { read: 1, write: 2, admin: 3 };

function authOrigin(env: Env): string {
  return (env.AUTH_ORIGIN || "https://auth.inds.space").replace(/\/$/, "");
}

function identityHeaders(request: Request): Headers {
  const headers = new Headers({ accept: "application/json" });
  for (const name of ["cookie", "authorization", "x-api-key", "user-agent", "origin", "cf-connecting-ip"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

/** Bearer, Basic (password part) or x-api-key credential, if any. */
export function credentialFromRequest(request: Request): string | null {
  const explicit = request.headers.get("x-api-key")?.trim();
  if (explicit) return explicit;
  const authorization = request.headers.get("authorization")?.trim();
  if (!authorization) return null;
  const bearer = authorization.match(/^Bearer\s+(.+)$/i);
  if (bearer) return bearer[1].trim();
  const basic = authorization.match(/^Basic\s+(.+)$/i);
  if (!basic) return null;
  try {
    const decoded = atob(basic[1]);
    const colon = decoded.indexOf(":");
    return colon >= 0 ? decoded.slice(colon + 1).trim() || null : null;
  } catch {
    return null;
  }
}

function normalizeGrant(raw: unknown, authType: string): TokenGrant | null {
  if (authType === "session") return null;
  const token = (raw ?? {}) as Partial<TokenGrant>;
  const permission: Permission = token.permission === "read" || token.permission === "admin" ? token.permission : "write";
  return {
    kind: token.kind === "oauth" ? "oauth" : "pat",
    id: token.id ?? null,
    permission,
    repositories: Array.isArray(token.repositories) ? token.repositories.map((item) => String(item).toLowerCase()) : null,
    scopes: Array.isArray(token.scopes) ? token.scopes.map(String) : [...ALL_AREAS],
    clientId: token.clientId ?? null,
  };
}

const cache = new WeakMap<Request, Promise<AuthPrincipal | null>>();

/** Identify the caller once per request. */
export function authenticate(request: Request, env: Env, exec?: ExecutionContext): Promise<AuthPrincipal | null> {
  let pending = cache.get(request);
  if (!pending) {
    pending = resolvePrincipal(request, env, exec);
    cache.set(request, pending);
  }
  return pending;
}

/** Reuse an already-resolved principal for an internal request (MCP tool calls). */
export function primeAuth(request: Request, principal: AuthPrincipal | null): void {
  cache.set(request, Promise.resolve(principal));
}

async function resolvePrincipal(request: Request, env: Env, exec?: ExecutionContext): Promise<AuthPrincipal | null> {
  const credential = credentialFromRequest(request);
  if (credential?.startsWith(REPO_TOKEN_PREFIX)) return principalFromRepoToken(env, credential, exec);

  if (env.ENVIRONMENT === "test" && env.TEST_PRINCIPALS) {
    if (!credential) return null;
    const principals = JSON.parse(env.TEST_PRINCIPALS) as Record<string, Partial<AuthPrincipal>>;
    const found = principals[credential];
    if (!found) return null;
    return {
      id: found.id!, name: found.name ?? found.username ?? found.id!, email: found.email ?? "",
      username: found.username, image: null, authType: found.token ? "api_key" : "session",
      roles: found.roles ?? [], permissions: found.permissions ?? [], organizations: found.organizations ?? [],
      token: found.token ? normalizeGrant(found.token, "api_key") : null,
    };
  }

  const hasCredential = !!credential || !!request.headers.get("cookie");
  if (!hasCredential) return null;

  const response = await fetch(authOrigin(env) + "/api/machine/principal", {
    method: "GET",
    headers: identityHeaders(request),
    redirect: "manual",
  });
  if (!response.ok) return null;

  const body = await response.json() as {
    active?: boolean;
    authType?: "session" | "api_key" | "oauth";
    token?: unknown;
    user?: { id?: string; name?: string; email?: string; username?: string | null; image?: string | null };
    roles?: string[];
    permissions?: string[];
    organizations?: Array<{ id: string; name: string; slug: string; role: string }>;
  };
  if (!body.active || !body.user?.id || !body.authType) return null;

  return {
    id: body.user.id,
    name: body.user.name ?? body.user.username ?? body.user.id,
    email: body.user.email ?? "",
    username: body.user.username ?? undefined,
    image: body.user.image ?? null,
    authType: body.authType,
    roles: body.roles ?? [],
    permissions: body.permissions ?? [],
    organizations: body.organizations ?? [],
    token: normalizeGrant(body.token, body.authType),
  };
}

export async function requireAuth(request: Request, env: Env): Promise<AuthPrincipal> {
  const principal = await authenticate(request, env);
  if (!principal) throw fail(401, "Unauthorized");
  return principal;
}

/** A signed-in person (not a deploy key or agent token). */
export async function requireUser(request: Request, env: Env): Promise<AuthPrincipal> {
  const principal = await requireAuth(request, env);
  if (principal.authType === "repo_token") throw fail(403, "This credential cannot act as a user");
  return principal;
}

export async function currentPrincipal(request: Request, env: Env): Promise<Response> {
  const principal = await authenticate(request, env);
  if (!principal) return Response.json({ error: "Unauthorized" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  return Response.json({ principal }, { headers: { "Cache-Control": "no-store" } });
}

export async function proxyAuthMachine(request: Request, env: Env, path: string): Promise<Response> {
  const headers = identityHeaders(request);
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);

  const upstream = await fetch(authOrigin(env) + path, {
    method: request.method,
    headers,
    body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    redirect: "manual",
  });

  const responseHeaders = new Headers();
  for (const name of ["content-type", "cache-control", "pragma"]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  responseHeaders.set("Cache-Control", "no-store");
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });
}

export function isOrgAdmin(principal: AuthPrincipal, orgId: string): boolean {
  const membership = principal.organizations.find((org) => org.id === orgId);
  if (!membership) return false;
  return membership.role.split(",").map((role) => role.trim()).some((role) => role === "owner" || role === "admin");
}

function orgPermission(principal: AuthPrincipal, repo: RepoRow): Permission | null {
  if (repo.owner_type !== "org") return null;
  if (!principal.organizations.some((org) => org.id === repo.owner_id)) return null;
  return isOrgAdmin(principal, repo.owner_id) ? "admin" : "write";
}

export function minPermission(a: Permission | null, b: Permission | null): Permission | null {
  if (!a || !b) return null;
  return rank[a] <= rank[b] ? a : b;
}

export function isPlatformAdmin(principal: AuthPrincipal | null): boolean {
  return !!principal && principal.authType !== "repo_token" && (principal.roles.includes("admin") || principal.permissions.includes("*"));
}

/** Highest permission the caller holds on the repository, ignoring public visibility. */
export async function repoPermission(env: Env, repo: RepoRow, principal: AuthPrincipal | null): Promise<Permission | null> {
  if (!principal) return null;
  const token = principal.token;

  if (principal.authType === "repo_token" && token) {
    if (token.repoIds?.includes(repo.id)) return token.permission;
    if (token.readRepoIds?.includes(repo.id)) return "read";
    return null;
  }

  if (token?.repositories && !token.repositories.includes(`${repo.owner_slug}/${repo.name}`.toLowerCase())) return null;

  let best: Permission | null = null;
  if (isPlatformAdmin(principal)) best = "admin";
  else if (repo.owner_type === "user" && repo.owner_id === principal.id) best = "admin";
  else {
    best = orgPermission(principal, repo);
    const row = await env.DB.prepare(
      `SELECT permission FROM repository_access WHERE repo_id = ?1 AND subject_type = 'user' AND subject_id = ?2`
    ).bind(repo.id, principal.id).first<{ permission: Permission }>();
    if (row && (!best || rank[row.permission] > rank[best])) best = row.permission;
  }
  return token ? minPermission(best, token.permission) : best;
}

export function hasPermission(repo: RepoRow, permission: Permission | null, required: Permission): boolean {
  if (required === "read" && repo.visibility === "public") return true;
  return !!permission && rank[permission] >= rank[required];
}

export async function canAccessRepo(env: Env, repo: RepoRow, principal: AuthPrincipal | null, required: Permission): Promise<boolean> {
  return hasPermission(repo, await repoPermission(env, repo, principal), required);
}

/** Reject tokens that are not allowed to use this API area. */
export function requireArea(ctx: RepoContext, area: Area): void {
  const scopes = ctx.principal?.token?.scopes;
  if (scopes && !scopes.includes(area)) throw fail(403, `This token is not allowed to use ${area}`);
}

/**
 * Enforce a permission inside a repository handler. Unauthenticated callers get
 * 401; authenticated callers without access get 403 (the repo is already
 * visible to them, otherwise the context loader would have 404ed).
 */
export function requirePermission(ctx: RepoContext, required: Permission): AuthPrincipal {
  if (!ctx.principal) throw fail(401, "Sign in required");
  if (!hasPermission(ctx.repo, ctx.permission, required)) {
    throw fail(403, `${required} access to this repository is required`);
  }
  if (required !== "read" && ctx.repo.archived) throw fail(409, "This repository is archived and read-only");
  return ctx.principal;
}

/** Signed-in caller who can at least read the repository. */
export function requireParticipant(ctx: RepoContext): AuthPrincipal {
  if (!ctx.principal) throw fail(401, "Sign in required");
  if (ctx.principal.token?.kind === "deploy_key") throw fail(403, "Deploy keys can only use Git");
  if (ctx.repo.archived) throw fail(409, "This repository is archived and read-only");
  return ctx.principal;
}

export function displayName(principal: AuthPrincipal): string {
  if (principal.agent) return principal.agent;
  return principal.username || principal.name || principal.id;
}
