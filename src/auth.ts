import type { AuthPrincipal, Env, Permission, RepoRow } from "./types";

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

export async function canAccessRepo(
  env: Env,
  repo: RepoRow,
  principal: AuthPrincipal | null,
  required: Permission
): Promise<boolean> {
  if (required === "read" && repo.visibility === "public") return true;
  if (!principal) return false;

  if (principal.roles.includes("admin") || principal.permissions.includes("*")) return true;
  if (repo.owner_type === "user" && repo.owner_id === principal.id) return true;

  const inherited = orgPermission(principal, repo);
  if (inherited && rank[inherited] >= rank[required]) return true;

  const row = await env.DB.prepare(
    `SELECT permission FROM repository_access
     WHERE repo_id = ?1 AND subject_type = 'user' AND subject_id = ?2`
  ).bind(repo.id, principal.id).first<{ permission: Permission }>();

  return !!row && rank[row.permission] >= rank[required];
}
