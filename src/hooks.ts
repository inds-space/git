import { displayName, isOrgAdmin, isPlatformAdmin, requirePermission, requireUser } from "./auth.ts";
import { decryptSecret, encryptSecret, hmacHex } from "./crypto.ts";
import { fail, json, noContent, readJson, text } from "./http.ts";
import { findProfile } from "./profiles.ts";
import { cloneUrl, forgeOrigin, repoPath } from "./repos.ts";
import { mintRepoToken } from "./tokens.ts";
import type { AuthPrincipal, Env, RepoContext, RepoRow } from "./types.ts";

// Webhooks notify outside systems about forge events. Agents are webhooks
// that receive work: when an agent is assigned, mentioned or asked to review,
// it gets an `agent.task` delivery with instructions and a short-lived
// credential scoped to its workspace, so it can start without a human.

export const WEBHOOK_EVENTS = [
  "push", "repository", "pull_request", "pull_request_review", "pull_request_comment",
  "issue", "issue_comment", "discussion", "discussion_comment", "release", "star", "workspace",
] as const;

/** What wakes an agent. */
export const AGENT_TRIGGERS = ["assigned", "mentioned", "review_requested", "changes_requested", "pull_request_opened"] as const;
export type AgentTrigger = (typeof AGENT_TRIGGERS)[number];

const RETRY_DELAYS = [60, 300, 1800, 7200, 21600];
const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,38}$/;

export interface HookRow {
  id: string;
  scope_type: "repo" | "owner";
  scope_id: string;
  kind: "webhook" | "agent";
  name: string | null;
  url: string;
  secret_ciphertext: string;
  secret_nonce: string;
  events: string;
  active: number;
  created_by: string;
  created_at: string;
  updated_at: string;
}

/** Credential minted fresh for each agent delivery attempt; never stored. */
export interface CredentialSpec {
  repoId: number;
  readRepoId: number | null;
  permission: "read" | "write";
  branches: string[] | null;
  agent: string;
  workspaceId: string | null;
  createdBy: string;
  ttlSeconds: number;
}

function hookJson(row: HookRow) {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    url: row.url,
    events: JSON.parse(row.events) as string[],
    active: !!row.active,
    scope: row.scope_type,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function repoJson(env: Env, repo: RepoRow) {
  return {
    id: repo.id,
    full_name: repoPath(repo),
    owner: repo.owner_slug,
    name: repo.name,
    visibility: repo.visibility,
    default_branch: repo.default_branch,
    clone_url: cloneUrl(env, repo),
    html_url: `${forgeOrigin(env)}/${repoPath(repo)}`,
    archived: !!repo.archived,
    fork: !!repo.parent_id,
  };
}

export function senderJson(principal: AuthPrincipal | null) {
  if (!principal) return null;
  return { id: principal.id, login: displayName(principal), agent: principal.agent ?? null };
}

function validateUrl(value: unknown, env: Env): string {
  const url = text(value, "url", 500, { required: true });
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw fail(400, "url must be an absolute https:// URL");
  }
  const testHttp = env.ENVIRONMENT === "test" && parsed.protocol === "http:";
  if (parsed.protocol !== "https:" && !testHttp) throw fail(400, "url must use https");
  if (parsed.username || parsed.password) throw fail(400, "url must not contain credentials");
  return parsed.toString();
}

function validateEvents(kind: "webhook" | "agent", value: unknown): string[] {
  const allowed: readonly string[] = kind === "agent" ? AGENT_TRIGGERS : ["*", ...WEBHOOK_EVENTS];
  const fallback = kind === "agent" ? ["assigned", "mentioned", "review_requested", "changes_requested"] : ["*"];
  if (value == null) return fallback;
  if (!Array.isArray(value) || !value.length || !value.every((item) => typeof item === "string" && allowed.includes(item))) {
    throw fail(400, `events must be a non-empty list of: ${allowed.join(", ")}`);
  }
  return [...new Set(value as string[])];
}

async function createHook(env: Env, principal: AuthPrincipal, scopeType: "repo" | "owner", scopeId: string, request: Request): Promise<Response> {
  const body = await readJson<{ kind: string; name: string; url: string; secret: string; events: string[]; active: boolean }>(request);
  const kind = body.kind === "agent" ? "agent" : "webhook";
  const url = validateUrl(body.url, env);
  const events = validateEvents(kind, body.events);
  let name: string | null = null;
  if (kind === "agent") {
    name = text(body.name, "name", 39, { required: true }).toLowerCase();
    if (!AGENT_NAME.test(name)) throw fail(400, "Agent names use lowercase letters, digits and '-' (max 39)");
  }
  const secret = typeof body.secret === "string" && body.secret.length >= 16 ? body.secret : crypto.randomUUID() + crypto.randomUUID();
  if (secret.length > 256) throw fail(400, "secret must be at most 256 characters");
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM hooks WHERE scope_type = ?1 AND scope_id = ?2").bind(scopeType, scopeId).first<{ n: number }>();
  if ((count?.n ?? 0) >= 20) throw fail(400, "At most 20 webhooks and agents per repository or owner");

  const encrypted = await encryptSecret(env, secret);
  try {
    const row = await env.DB.prepare(
      `INSERT INTO hooks (id, scope_type, scope_id, kind, name, url, secret_ciphertext, secret_nonce, events, active, created_by)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11) RETURNING *`
    ).bind(crypto.randomUUID(), scopeType, scopeId, kind, name, url, encrypted.ciphertext, encrypted.nonce,
      JSON.stringify(events), body.active === false ? 0 : 1, principal.id).first<HookRow>();
    return json({ hook: hookJson(row!), secret }, { status: 201 });
  } catch (error) {
    if (String(error).includes("UNIQUE")) throw fail(409, `An agent named ${name} already exists here`);
    throw error;
  }
}

async function updateHook(env: Env, row: HookRow, request: Request): Promise<Response> {
  const body = await readJson<{ url: string; secret: string; events: string[]; active: boolean }>(request);
  const url = body.url === undefined ? row.url : validateUrl(body.url, env);
  const events = body.events === undefined ? JSON.parse(row.events) : validateEvents(row.kind, body.events);
  let ciphertext = row.secret_ciphertext;
  let nonce = row.secret_nonce;
  if (body.secret !== undefined) {
    if (typeof body.secret !== "string" || body.secret.length < 16 || body.secret.length > 256) throw fail(400, "secret must be 16-256 characters");
    const encrypted = await encryptSecret(env, body.secret);
    ciphertext = encrypted.ciphertext;
    nonce = encrypted.nonce;
  }
  const updated = await env.DB.prepare(
    `UPDATE hooks SET url = ?1, events = ?2, active = ?3, secret_ciphertext = ?4, secret_nonce = ?5, updated_at = CURRENT_TIMESTAMP
     WHERE id = ?6 RETURNING *`
  ).bind(url, JSON.stringify(events), body.active === undefined ? row.active : body.active ? 1 : 0, ciphertext, nonce, row.id).first<HookRow>();
  return json({ hook: hookJson(updated!) });
}

async function findHook(env: Env, scopeType: "repo" | "owner", scopeId: string, id: string): Promise<HookRow> {
  const row = await env.DB.prepare("SELECT * FROM hooks WHERE id = ?1 AND scope_type = ?2 AND scope_id = ?3")
    .bind(id, scopeType, scopeId).first<HookRow>();
  if (!row) throw fail(404, "Unknown webhook");
  return row;
}

async function listDeliveries(env: Env, hook: HookRow): Promise<Response> {
  const rows = await env.DB.prepare(
    `SELECT id, event, status, attempts, response_status, response_body, created_at, delivered_at, next_attempt_at
     FROM hook_deliveries WHERE hook_id = ?1 ORDER BY created_at DESC LIMIT 50`
  ).bind(hook.id).all();
  return json({ deliveries: rows.results });
}

// Repository-scoped hooks (repo admins).

export async function listRepoHooks(ctx: RepoContext): Promise<Response> {
  requirePermission(ctx, "admin");
  const rows = await ctx.env.DB.prepare(
    `SELECT * FROM hooks WHERE (scope_type = 'repo' AND scope_id = ?1) OR (scope_type = 'owner' AND scope_id = ?2) ORDER BY created_at`
  ).bind(String(ctx.repo.id), ctx.repo.owner_id).all<HookRow>();
  return json({ hooks: rows.results.map(hookJson) });
}

export async function createRepoHook(ctx: RepoContext): Promise<Response> {
  const principal = requirePermission(ctx, "admin");
  return createHook(ctx.env, principal, "repo", String(ctx.repo.id), ctx.request);
}

export async function updateRepoHook(ctx: RepoContext, id: string): Promise<Response> {
  requirePermission(ctx, "admin");
  return updateHook(ctx.env, await findHook(ctx.env, "repo", String(ctx.repo.id), id), ctx.request);
}

export async function deleteRepoHook(ctx: RepoContext, id: string): Promise<Response> {
  requirePermission(ctx, "admin");
  const hook = await findHook(ctx.env, "repo", String(ctx.repo.id), id);
  await ctx.env.DB.prepare("DELETE FROM hooks WHERE id = ?1").bind(hook.id).run();
  return noContent();
}

export async function repoHookDeliveries(ctx: RepoContext, id: string): Promise<Response> {
  requirePermission(ctx, "admin");
  return listDeliveries(ctx.env, await findHook(ctx.env, "repo", String(ctx.repo.id), id));
}

export async function pingRepoHook(ctx: RepoContext, id: string): Promise<Response> {
  requirePermission(ctx, "admin");
  const hook = await findHook(ctx.env, "repo", String(ctx.repo.id), id);
  const delivery = await enqueue(ctx.env, hook, ctx.repo.id, "ping", { zen: "Keep it small.", hook: hookJson(hook), repository: repoJson(ctx.env, ctx.repo) });
  const result = await attemptDelivery(ctx.env, delivery);
  return json({ delivery: result });
}

/** Agents that can be assigned or mentioned in this repository. */
export async function listAgents(ctx: RepoContext): Promise<Response> {
  const rows = await ctx.env.DB.prepare(
    `SELECT name, events, scope_type FROM hooks WHERE kind = 'agent' AND active = 1
       AND ((scope_type = 'repo' AND scope_id = ?1) OR (scope_type = 'owner' AND scope_id = ?2)) ORDER BY name`
  ).bind(String(ctx.repo.id), ctx.repo.owner_id).all<{ name: string; events: string; scope_type: string }>();
  return json({ agents: rows.results.map((row) => ({ name: row.name, triggers: JSON.parse(row.events), scope: row.scope_type })) });
}

// Owner-scoped hooks (the user themself, or org owners/admins) cover every repository of the owner.

async function requireOwnerAdmin(request: Request, env: Env, slug: string): Promise<{ principal: AuthPrincipal; ownerId: string }> {
  const principal = await requireUser(request, env);
  if (principal.username?.toLowerCase() === slug.toLowerCase()) return { principal, ownerId: principal.id };
  const org = principal.organizations.find((item) => item.slug.toLowerCase() === slug.toLowerCase());
  if (org && (isOrgAdmin(principal, org.id) || isPlatformAdmin(principal))) return { principal, ownerId: org.id };
  const profile = await findProfile(env, slug);
  if (profile && isPlatformAdmin(principal)) return { principal, ownerId: profile.id };
  throw fail(403, "Only the owner or organization admins can manage owner-wide webhooks");
}

export async function ownerHooks(request: Request, env: Env, slug: string, id?: string, sub?: string): Promise<Response> {
  const { principal, ownerId } = await requireOwnerAdmin(request, env, slug);
  if (!id) {
    if (request.method === "GET") {
      const rows = await env.DB.prepare("SELECT * FROM hooks WHERE scope_type = 'owner' AND scope_id = ?1 ORDER BY created_at").bind(ownerId).all<HookRow>();
      return json({ hooks: rows.results.map(hookJson) });
    }
    if (request.method === "POST") return createHook(env, principal, "owner", ownerId, request);
    throw fail(405, "Method not allowed");
  }
  const hook = await findHook(env, "owner", ownerId, id);
  if (sub === "deliveries" && request.method === "GET") return listDeliveries(env, hook);
  if (sub) throw fail(404, "Not found");
  if (request.method === "PATCH") return updateHook(env, hook, request);
  if (request.method === "DELETE") {
    await env.DB.prepare("DELETE FROM hooks WHERE id = ?1").bind(hook.id).run();
    return noContent();
  }
  throw fail(405, "Method not allowed");
}

// Delivery.

interface DeliveryRow {
  id: string;
  hook_id: string;
  repo_id: number | null;
  event: string;
  payload: string;
  attempts: number;
}

async function enqueue(env: Env, hook: HookRow, repoId: number | null, event: string, payload: object, credential?: CredentialSpec): Promise<DeliveryRow> {
  const id = crypto.randomUUID();
  const stored = JSON.stringify({ ...payload, ...(credential ? { _credential: credential } : {}) });
  await env.DB.prepare(
    "INSERT INTO hook_deliveries (id, hook_id, repo_id, event, payload, next_attempt_at) VALUES (?1, ?2, ?3, ?4, ?5, CURRENT_TIMESTAMP)"
  ).bind(id, hook.id, repoId, event, stored).run();
  return { id, hook_id: hook.id, repo_id: repoId, event, payload: stored, attempts: 0 };
}

async function attemptDelivery(env: Env, delivery: DeliveryRow) {
  const hook = await env.DB.prepare("SELECT * FROM hooks WHERE id = ?1").bind(delivery.hook_id).first<HookRow>();
  if (!hook || !hook.active) {
    await env.DB.prepare("UPDATE hook_deliveries SET status = 'failed', next_attempt_at = NULL WHERE id = ?1").bind(delivery.id).run();
    return { id: delivery.id, status: "failed" };
  }
  const stored = JSON.parse(delivery.payload) as Record<string, unknown> & { _credential?: CredentialSpec };
  const { _credential: credential, ...payload } = stored;
  if (credential) {
    // A fresh credential per attempt; only its description is stored.
    const minted = await mintRepoToken(env, {
      kind: credential.workspaceId ? "workspace" : "agent",
      repoId: credential.repoId,
      readRepoId: credential.readRepoId,
      permission: credential.permission,
      branches: credential.branches,
      agent: credential.agent,
      workspaceId: credential.workspaceId,
      createdBy: credential.createdBy,
      title: `agent ${credential.agent}`,
      ttlSeconds: credential.ttlSeconds,
    });
    payload.credentials = { token: minted.token, expires_at: minted.row.expires_at, type: "bearer" };
  }
  const body = JSON.stringify({ ...payload, delivery: delivery.id });
  const secret = await decryptSecret(env, hook.secret_ciphertext, hook.secret_nonce);
  const signature = await hmacHex(secret, body);

  let status = 0;
  let responseBody = "";
  try {
    const response = await fetch(hook.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "inds-git-hooks/1",
        "x-inds-event": delivery.event,
        "x-inds-delivery": delivery.id,
        "x-inds-hook-id": hook.id,
        "x-inds-signature-256": `sha256=${signature}`,
      },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    status = response.status;
    responseBody = (await response.text().catch(() => "")).slice(0, 2000);
  } catch (error) {
    responseBody = String(error).slice(0, 2000);
  }

  const ok = status >= 200 && status < 300;
  const attempts = delivery.attempts + 1;
  const delay = RETRY_DELAYS[attempts - 1];
  const nextStatus = ok ? "delivered" : delay === undefined ? "failed" : "pending";
  await env.DB.prepare(
    `UPDATE hook_deliveries SET status = ?2, attempts = ?3, response_status = ?4, response_body = ?5,
       delivered_at = CASE WHEN ?2 = 'delivered' THEN CURRENT_TIMESTAMP END,
       next_attempt_at = CASE WHEN ?2 = 'pending' THEN datetime('now', '+' || ?6 || ' seconds') END
     WHERE id = ?1`
  ).bind(delivery.id, nextStatus, attempts, status || null, responseBody, delay ?? 0).run();
  return { id: delivery.id, status: nextStatus, responseStatus: status || null, attempts };
}

/** Retry due deliveries; called from the cron trigger. */
export async function retryDeliveries(env: Env): Promise<void> {
  const due = await env.DB.prepare(
    `SELECT id, hook_id, repo_id, event, payload, attempts FROM hook_deliveries
     WHERE status = 'pending' AND next_attempt_at <= CURRENT_TIMESTAMP
       AND (attempts > 0 OR created_at <= datetime('now', '-2 minutes'))
     ORDER BY next_attempt_at LIMIT 50`
  ).all<DeliveryRow>();
  await Promise.allSettled(due.results.map((delivery) => attemptDelivery(env, delivery)));
  // Keep a week of history.
  await env.DB.prepare("DELETE FROM hook_deliveries WHERE created_at < datetime('now', '-7 days')").run();
}

/** Webhooks of a repository and its owner that subscribe to `event`. */
async function subscribers(env: Env, repo: RepoRow, event: string): Promise<HookRow[]> {
  const rows = await env.DB.prepare(
    `SELECT * FROM hooks WHERE kind = 'webhook' AND active = 1
       AND ((scope_type = 'repo' AND scope_id = ?1) OR (scope_type = 'owner' AND scope_id = ?2))`
  ).bind(String(repo.id), repo.owner_id).all<HookRow>();
  return rows.results.filter((hook) => {
    const events = JSON.parse(hook.events) as string[];
    return events.includes("*") || events.includes(event);
  });
}

/**
 * Deliver an event to every subscribed webhook. Workspaces report to their
 * parent repository's hooks. Runs in the background.
 */
export function emit(env: Env, exec: ExecutionContext, repo: RepoRow, event: string, action: string | null, data: object, sender: AuthPrincipal | null): void {
  exec.waitUntil((async () => {
    const target = repo.kind === "workspace" && repo.parent_id
      ? (await env.DB.prepare("SELECT * FROM repositories WHERE id = ?1").bind(repo.parent_id).first<RepoRow>()) ?? repo
      : repo;
    const hooks = await subscribers(env, target, event);
    if (!hooks.length) return;
    const payload = {
      event,
      action,
      repository: repoJson(env, repo),
      sender: senderJson(sender),
      created_at: new Date().toISOString(),
      ...data,
    };
    for (const hook of hooks) {
      const delivery = await enqueue(env, hook, repo.id, event, payload);
      await attemptDelivery(env, delivery);
    }
  })().catch((error) => console.error("event delivery failed", event, error)));
}

export async function findAgent(env: Env, repo: RepoRow, name: string): Promise<HookRow | null> {
  return env.DB.prepare(
    `SELECT * FROM hooks WHERE kind = 'agent' AND active = 1 AND name = ?1
       AND ((scope_type = 'repo' AND scope_id = ?2) OR (scope_type = 'owner' AND scope_id = ?3))
     ORDER BY CASE scope_type WHEN 'repo' THEN 0 ELSE 1 END LIMIT 1`
  ).bind(name.toLowerCase(), String(repo.id), repo.owner_id).first<HookRow>();
}

/** Send an `agent.task` to an agent, with a credential minted at delivery time. */
export async function dispatchAgent(
  env: Env,
  agent: HookRow,
  repo: RepoRow,
  trigger: AgentTrigger,
  task: object,
  credential: CredentialSpec,
  sender: AuthPrincipal | null
): Promise<{ delivery: string; status: string } | null> {
  const triggers = JSON.parse(agent.events) as string[];
  if (!triggers.includes(trigger)) return null;
  const payload = {
    event: "agent.task",
    action: trigger,
    agent: agent.name,
    repository: repoJson(env, repo),
    sender: senderJson(sender),
    task,
    api: { base: `${forgeOrigin(env)}/api`, mcp: `${forgeOrigin(env)}/mcp`, docs: `${forgeOrigin(env)}/llms.txt` },
    created_at: new Date().toISOString(),
  };
  const delivery = await enqueue(env, agent, repo.id, "agent.task", payload, credential);
  const result = await attemptDelivery(env, delivery);
  return { delivery: delivery.id, status: result.status };
}
