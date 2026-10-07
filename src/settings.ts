import { requirePermission } from "./auth.ts";
import { encryptSecret } from "./crypto.ts";
import { fail, json, noContent, readJson } from "./http.ts";
import type { CiRunner, RepoContext } from "./types.ts";

export async function putSecret(ctx: RepoContext, secretName: string): Promise<Response> {
  requirePermission(ctx, "admin");
  if (!/^[A-Z_][A-Z0-9_]*$/.test(secretName) || secretName.length > 100 || secretName.startsWith("INDS_")) {
    return Response.json({ error: "invalid_secret_name" }, { status: 400 });
  }

  const body = await readJson<{ value: string }>(ctx.request, 128 * 1024);
  if (typeof body.value !== "string" || body.value.length === 0) {
    return Response.json({ error: "secret value is required" }, { status: 400 });
  }
  if (body.value.length > 64 * 1024) throw fail(400, "secret value must be at most 64 KiB");

  const count = await ctx.env.DB.prepare("SELECT COUNT(*) AS count FROM ci_secrets WHERE repo_id = ?1 AND name != ?2")
    .bind(ctx.repo.id, secretName).first<{ count: number }>();
  if ((count?.count ?? 0) >= 100) throw fail(400, "A repository can hold at most 100 secrets");

  const encrypted = await encryptSecret(ctx.env, body.value);
  await ctx.env.DB.prepare(
    `INSERT INTO ci_secrets (repo_id, name, ciphertext, nonce, key_version)
     VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(repo_id, name) DO UPDATE SET
       ciphertext = excluded.ciphertext,
       nonce = excluded.nonce,
       key_version = excluded.key_version,
       updated_at = CURRENT_TIMESTAMP`
  ).bind(ctx.repo.id, secretName, encrypted.ciphertext, encrypted.nonce, encrypted.keyVersion).run();

  return noContent();
}

export async function listSecrets(ctx: RepoContext): Promise<Response> {
  requirePermission(ctx, "admin");
  const rows = await ctx.env.DB.prepare(
    "SELECT name, key_version, created_at, updated_at FROM ci_secrets WHERE repo_id = ?1 ORDER BY name"
  ).bind(ctx.repo.id).all();

  return json({ secrets: rows.results });
}

export async function deleteSecret(ctx: RepoContext, secretName: string): Promise<Response> {
  requirePermission(ctx, "admin");
  await ctx.env.DB.prepare("DELETE FROM ci_secrets WHERE repo_id = ?1 AND name = ?2")
    .bind(ctx.repo.id, secretName)
    .run();
  return noContent();
}

export async function setRunner(ctx: RepoContext): Promise<Response> {
  requirePermission(ctx, "admin");
  const body = await readJson<{ runner: CiRunner }>(ctx.request);
  if (body.runner !== "sandbox" && body.runner !== "container") {
    return Response.json({ error: "runner must be sandbox or container" }, { status: 400 });
  }

  await ctx.env.DB.prepare(
    "UPDATE repositories SET ci_runner = ?1, updated_at = CURRENT_TIMESTAMP WHERE id = ?2"
  ).bind(body.runner, ctx.repo.id).run();

  return json({ runner: body.runner });
}
