import { requireAuth, canAccessRepo } from "./auth";
import { encryptSecret } from "./crypto";
import { findRepo } from "./repos";
import type { CiRunner, Env } from "./types";

async function requireAdmin(request: Request, env: Env, owner: string, name: string) {
  const principal = await requireAuth(request, env);
  const repo = await findRepo(env, owner, name);
  if (!repo) throw new Response("Not Found", { status: 404 });
  if (!(await canAccessRepo(env, repo, principal, "admin"))) {
    throw new Response("Forbidden", { status: 403 });
  }
  return { principal, repo };
}

export async function putSecret(request: Request, env: Env, owner: string, name: string, secretName: string): Promise<Response> {
  const { repo } = await requireAdmin(request, env, owner, name);
  if (!/^[A-Z_][A-Z0-9_]*$/.test(secretName)) {
    return Response.json({ error: "invalid_secret_name" }, { status: 400 });
  }

  const body = await request.json() as { value?: string };
  if (typeof body.value !== "string" || body.value.length === 0) {
    return Response.json({ error: "secret value is required" }, { status: 400 });
  }

  const encrypted = await encryptSecret(env, body.value);
  await env.DB.prepare(
    `INSERT INTO ci_secrets (repo_id, name, ciphertext, nonce, key_version)
     VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(repo_id, name) DO UPDATE SET
       ciphertext = excluded.ciphertext,
       nonce = excluded.nonce,
       key_version = excluded.key_version,
       updated_at = CURRENT_TIMESTAMP`
  ).bind(repo.id, secretName, encrypted.ciphertext, encrypted.nonce, encrypted.keyVersion).run();

  return new Response(null, { status: 204 });
}

export async function listSecrets(request: Request, env: Env, owner: string, name: string): Promise<Response> {
  const { repo } = await requireAdmin(request, env, owner, name);
  const rows = await env.DB.prepare(
    "SELECT name, key_version, created_at, updated_at FROM ci_secrets WHERE repo_id = ?1 ORDER BY name"
  ).bind(repo.id).all();

  return Response.json({ secrets: rows.results });
}

export async function deleteSecret(request: Request, env: Env, owner: string, name: string, secretName: string): Promise<Response> {
  const { repo } = await requireAdmin(request, env, owner, name);
  await env.DB.prepare("DELETE FROM ci_secrets WHERE repo_id = ?1 AND name = ?2")
    .bind(repo.id, secretName)
    .run();
  return new Response(null, { status: 204 });
}

export async function setRunner(request: Request, env: Env, owner: string, name: string): Promise<Response> {
  const { repo } = await requireAdmin(request, env, owner, name);
  const body = await request.json() as { runner?: CiRunner };
  if (body.runner !== "sandbox" && body.runner !== "container") {
    return Response.json({ error: "runner must be sandbox or container" }, { status: 400 });
  }

  await env.DB.prepare(
    "UPDATE repositories SET ci_runner = ?1, updated_at = CURRENT_TIMESTAMP WHERE id = ?2"
  ).bind(body.runner, repo.id).run();

  return Response.json({ runner: body.runner });
}
