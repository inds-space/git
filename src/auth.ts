import type { AuthPrincipal, Env, Permission, RepoRow } from "./types";

const rank: Record<Permission, number> = { read: 1, write: 2, admin: 3 };

export async function authenticate(request: Request, env: Env): Promise<AuthPrincipal | null> {
  const authorization = request.headers.get("authorization");
  if (!authorization) return null;

  const response = await fetch(env.AUTH_INTROSPECTION_URL, {
    method: "POST",
    headers: {
      authorization,
      accept: "application/json"
    }
  });

  if (!response.ok) return null;

  const body = await response.json() as {
    active?: boolean;
    sub?: string;
    username?: string;
  };

  if (!body.active || !body.sub) return null;
  return { id: body.sub, username: body.username };
}

export async function requireAuth(request: Request, env: Env): Promise<AuthPrincipal> {
  const principal = await authenticate(request, env);
  if (!principal) throw new Response("Unauthorized", { status: 401 });
  return principal;
}

export async function canAccessRepo(
  env: Env,
  repo: RepoRow,
  principal: AuthPrincipal | null,
  required: Permission
): Promise<boolean> {
  if (required === "read" && repo.visibility === "public") return true;
  if (!principal) return false;
  if (repo.owner_id === principal.id) return true;

  const row = await env.DB.prepare(
    `SELECT permission FROM repository_access
     WHERE repo_id = ?1 AND subject_type = 'user' AND subject_id = ?2`
  ).bind(repo.id, principal.id).first<{ permission: Permission }>();

  return !!row && rank[row.permission] >= rank[required];
}
