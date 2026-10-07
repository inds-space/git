import { fail } from "./http.ts";
import type { AuthPrincipal, Env, Permission, RepoContext, RepoRow } from "./types.ts";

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

export async function authenticate(request: Request, env: Env): Promise<AuthPrincipal | null> {
  const hasCredential =
    !!request.headers.get("cookie") ||
    !!request.headers.get("authorization") ||
    !!request.headers.get("x-api-key");
  if (!hasCredential) return null;

  const response = await fetch(authOrigin(env) + "/api/machine/principal", {
    method: "GET",
    headers: identityHeaders(request),
    redirect: "manual",
  });

  if (!response.ok) return null;

  const body = await response.json() as {
    active?: boolean;
    authType?: "session" | "api_key";
    user?: { id?: string; name?: string; email?: string; username?: string | null };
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
    authType: body.authType,
    roles: body.roles ?? [],
    permissions: body.permissions ?? [],
    organizations: body.organizations ?? [],
  };
}

export async function requireAuth(request: Request, env: Env): Promise<AuthPrincipal> {
  const principal = await authenticate(request, env);
  if (!principal) {
    throw Response.json({ error: "Unauthorized" }, {
      status: 401,
      headers: { "Cache-Control": "no-store" },
    });
  }
  return principal;
}

export async function currentPrincipal(request: Request, env: Env): Promise<Response> {
  const principal = await authenticate(request, env);
  if (!principal) {
    return Response.json({ error: "Unauthorized" }, {
      status: 401,
      headers: { "Cache-Control": "no-store" },
    });
  }
  return Response.json({ principal }, {
    headers: { "Cache-Control": "no-store" },
  });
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

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

function orgPermission(principal: AuthPrincipal, repo: RepoRow): Permission | null {
  if (repo.owner_type !== "org") return null;
  const membership = principal.organizations.find((org) => org.id === repo.owner_id);
  if (!membership) return null;
  const roles = membership.role.split(",").map((role) => role.trim());
  return roles.some((role) => role === "owner" || role === "admin") ? "admin" : "write";
}

/** Highest permission the caller holds on the repository, ignoring public visibility. */
export async function repoPermission(
  env: Env,
  repo: RepoRow,
  principal: AuthPrincipal | null
): Promise<Permission | null> {
  if (!principal) return null;
  if (principal.roles.includes("admin") || principal.permissions.includes("*")) return "admin";
  if (repo.owner_type === "user" && repo.owner_id === principal.id) return "admin";

  let best = orgPermission(principal, repo);
  const row = await env.DB.prepare(
    `SELECT permission FROM repository_access
     WHERE repo_id = ?1 AND subject_type = 'user' AND subject_id = ?2`
  ).bind(repo.id, principal.id).first<{ permission: Permission }>();
  if (row && (!best || rank[row.permission] > rank[best])) best = row.permission;
  return best;
}

export function hasPermission(
  repo: RepoRow,
  permission: Permission | null,
  required: Permission
): boolean {
  if (required === "read" && repo.visibility === "public") return true;
  return !!permission && rank[permission] >= rank[required];
}

export async function canAccessRepo(
  env: Env,
  repo: RepoRow,
  principal: AuthPrincipal | null,
  required: Permission
): Promise<boolean> {
  if (required === "read" && repo.visibility === "public") return true;
  return hasPermission(repo, await repoPermission(env, repo, principal), required);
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
  return ctx.principal;
}

/** Signed-in caller who can at least read the repository. */
export function requireParticipant(ctx: RepoContext): AuthPrincipal {
  return requirePermission(ctx, "read");
}

export function displayName(principal: AuthPrincipal): string {
  return principal.username || principal.name || principal.id;
}
