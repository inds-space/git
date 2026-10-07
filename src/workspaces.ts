import { requirePermission } from "./auth.ts";
import { branchRef, openRemote, readRefs } from "./artifacts.ts";
import { emptyPack } from "./commits.ts";
import { listRefs, pushRefs } from "./gitproto.ts";
import { emit } from "./hooks.ts";
import { fail, json, noContent, readJson, text } from "./http.ts";
import { ZERO_SHA } from "./objects.ts";
import { cloneUrl, createFork, deleteRepository, findRepoById } from "./repos.ts";
import { mintRepoToken } from "./tokens.ts";
import type { AuthPrincipal, Env, RepoContext, RepoRow } from "./types.ts";

// A workspace is a private fork of a repository for one task, usually one
// agent's. Many agents can work concurrently, each in its own workspace,
// without touching the main repository until a proposal (pull request) is
// merged. Workspaces are hidden from listings and cleaned up after use.

export const WORKSPACE_TOKEN_TTL = 24 * 3600;
const IDLE_DAYS = 7;

export interface WorkspaceRow {
  id: string;
  repo_id: number;
  fork_repo_id: number | null;
  task: string;
  agent: string | null;
  base_branch: string;
  branch: string;
  issue_number: number | null;
  pull_number: number | null;
  status: "open" | "proposed" | "merged" | "closed";
  created_by: string;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "task";
}

export async function workspaceJson(env: Env, row: WorkspaceRow) {
  const fork = row.fork_repo_id ? await findRepoById(env, row.fork_repo_id) : null;
  return {
    id: row.id,
    task: row.task,
    agent: row.agent,
    status: row.status,
    base_branch: row.base_branch,
    branch: row.branch,
    issue: row.issue_number,
    pull_request: row.pull_number,
    repository: fork ? `${fork.owner_slug}/${fork.name}` : null,
    clone_url: fork ? cloneUrl(env, fork) : null,
    created_at: row.created_at,
    expires_at: row.expires_at,
  };
}

/** Fork `repo` for a task and create the working branch at the base branch tip. */
export async function createWorkspace(env: Env, repo: RepoRow, options: {
  task: string;
  base?: string;
  agent?: string | null;
  issueNumber?: number | null;
  createdBy: string;
}): Promise<{ workspace: WorkspaceRow; fork: RepoRow }> {
  if (repo.kind === "workspace") throw fail(400, "Workspaces cannot be forked into further workspaces");
  const base = options.base || repo.default_branch;
  const refs = await readRefs(env, repo);
  const baseSha = refs.refs.get(branchRef(base));
  if (!baseSha) throw fail(422, `Branch '${base}' does not exist`);

  const id = crypto.randomUUID();
  const short = id.slice(0, 8);
  const branch = `agent/${options.agent ? `${options.agent}/` : ""}${slug(options.task)}-${short}`;
  const fork = await createFork(env, repo, {
    owner: { type: repo.owner_type, id: repo.owner_id, slug: repo.owner_slug },
    name: `${repo.name.slice(0, 80)}.ws-${short}`,
    kind: "workspace",
    defaultBranchOnly: base === repo.default_branch,
  });

  // Forks complete asynchronously; hand out the workspace only once it has the base branch.
  const ready = await waitForBranch(env, fork, base, baseSha);
  // The fork shares every object with its parent, so the branch is a ref update with an empty pack.
  const remote = await openRemote(env, fork, "write");
  const pushed = ready && await pushRefs(remote, [{ ref: branchRef(branch), old: ZERO_SHA, new: baseSha }], await emptyPack());
  if (!pushed || !pushed.ok) {
    await deleteRepository(env, { waitUntil: () => undefined } as unknown as ExecutionContext, fork);
    throw fail(502, "Could not create the workspace branch");
  }

  const workspace = await env.DB.prepare(
    `INSERT INTO workspaces (id, repo_id, fork_repo_id, task, agent, base_branch, branch, issue_number, created_by, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, datetime('now', '+${IDLE_DAYS} days')) RETURNING *`
  ).bind(id, repo.id, fork.id, options.task, options.agent ?? null, base, branch, options.issueNumber ?? null, options.createdBy).first<WorkspaceRow>();
  return { workspace: workspace!, fork };
}

/** Poll a new fork until `branch` is at `sha` (Artifacts copies forks in the background). */
async function waitForBranch(env: Env, fork: RepoRow, branch: string, sha: string, timeoutMs = 30_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (let delay = 250; ; delay = Math.min(delay * 2, 2000)) {
    try {
      if ((await readRefs(env, fork)).refs.get(branchRef(branch)) === sha) return true;
    } catch {
      // Still being created.
    }
    if (Date.now() + delay > deadline) return false;
    await scheduler.wait(delay);
  }
}

export async function mintWorkspaceToken(env: Env, workspace: WorkspaceRow, createdBy: string) {
  return mintRepoToken(env, {
    kind: "workspace",
    repoId: workspace.fork_repo_id!,
    readRepoId: workspace.repo_id,
    permission: "write",
    agent: workspace.agent,
    workspaceId: workspace.id,
    createdBy,
    title: `workspace ${workspace.id.slice(0, 8)}`,
    ttlSeconds: WORKSPACE_TOKEN_TTL,
  });
}

async function findWorkspace(ctx: RepoContext, id: string): Promise<WorkspaceRow> {
  const row = await ctx.env.DB.prepare("SELECT * FROM workspaces WHERE id = ?1 AND repo_id = ?2").bind(id, ctx.repo.id).first<WorkspaceRow>();
  if (!row) throw fail(404, "Unknown workspace");
  return row;
}

/** Callers who may hand out workspace credentials: repo writers, or the workspace's own agent. */
function canManage(ctx: RepoContext, workspace: WorkspaceRow, principal: AuthPrincipal): boolean {
  if (principal.authType === "repo_token") return principal.token?.repoIds?.includes(workspace.fork_repo_id ?? -1) ?? false;
  return ctx.permission === "write" || ctx.permission === "admin";
}

export async function createWorkspaceRoute(ctx: RepoContext): Promise<Response> {
  const principal = requirePermission(ctx, "write");
  if (principal.authType === "repo_token") throw fail(403, "Agent credentials cannot create workspaces; ask a maintainer or dispatch the agent");
  const body = await readJson<{ task: string; base: string; agent: string; issue: number }>(ctx.request);
  const task = text(body.task, "task", 2000, { required: true });
  const agent = typeof body.agent === "string" && body.agent ? body.agent.toLowerCase() : null;
  const open = await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM workspaces WHERE repo_id = ?1 AND status IN ('open', 'proposed')")
    .bind(ctx.repo.id).first<{ n: number }>();
  if ((open?.n ?? 0) >= 100) throw fail(429, "This repository has 100 active workspaces; close some first");

  const { workspace } = await createWorkspace(ctx.env, ctx.repo, {
    task, base: typeof body.base === "string" ? body.base : undefined, agent,
    issueNumber: Number.isSafeInteger(body.issue) ? body.issue : null, createdBy: principal.id,
  });
  const credential = await mintWorkspaceToken(ctx.env, workspace, principal.id);
  emit(ctx.env, ctx.exec, ctx.repo, "workspace", "created", { workspace: await workspaceJson(ctx.env, workspace) }, principal);
  return json({ workspace: await workspaceJson(ctx.env, workspace), token: credential.token, token_expires_at: credential.row.expires_at }, { status: 201 });
}

export async function listWorkspaces(ctx: RepoContext): Promise<Response> {
  const status = ctx.url.searchParams.get("status");
  const rows = await ctx.env.DB.prepare(
    `SELECT * FROM workspaces WHERE repo_id = ?1 ${status === "all" ? "" : "AND status IN ('open', 'proposed')"}
     ORDER BY created_at DESC LIMIT 200`
  ).bind(ctx.repo.id).all<WorkspaceRow>();
  return json({ workspaces: await Promise.all(rows.results.map((row) => workspaceJson(ctx.env, row))) });
}

export async function getWorkspace(ctx: RepoContext, id: string): Promise<Response> {
  return json({ workspace: await workspaceJson(ctx.env, await findWorkspace(ctx, id)) });
}

export async function workspaceToken(ctx: RepoContext, id: string): Promise<Response> {
  const principal = ctx.principal;
  if (!principal) throw fail(401, "Sign in required");
  const workspace = await findWorkspace(ctx, id);
  if (!canManage(ctx, workspace, principal)) throw fail(403, "Only repository writers or the workspace's agent can get a token");
  if (workspace.status !== "open" && workspace.status !== "proposed") throw fail(409, `Workspace is ${workspace.status}`);
  const credential = await mintWorkspaceToken(ctx.env, workspace, principal.onBehalfOf ?? principal.id);
  return json({ token: credential.token, token_expires_at: credential.row.expires_at });
}

export async function closeWorkspace(ctx: RepoContext, id: string): Promise<Response> {
  const principal = ctx.principal;
  if (!principal) throw fail(401, "Sign in required");
  const workspace = await findWorkspace(ctx, id);
  if (!canManage(ctx, workspace, principal)) throw fail(403, "Only repository writers or the workspace's agent can close it");
  await ctx.env.DB.batch([
    ctx.env.DB.prepare("UPDATE workspaces SET status = 'closed', updated_at = CURRENT_TIMESTAMP, expires_at = datetime('now', '+1 day') WHERE id = ?1").bind(workspace.id),
    ctx.env.DB.prepare("DELETE FROM repo_tokens WHERE workspace_id = ?1").bind(workspace.id),
    ...(workspace.pull_number
      ? [ctx.env.DB.prepare(
          "UPDATE pull_requests SET state = 'closed', closed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE repo_id = ?1 AND number = ?2 AND state = 'open'"
        ).bind(ctx.repo.id, workspace.pull_number)]
      : []),
  ]);
  emit(ctx.env, ctx.exec, ctx.repo, "workspace", "closed", { workspace: await workspaceJson(ctx.env, { ...workspace, status: "closed" }) }, principal);
  return noContent();
}

/**
 * Cron: delete the forks of finished workspaces a day after they finish, and
 * of idle ones after a week (a workspace with an open proposal stays).
 */
export async function cleanupWorkspaces(env: Env): Promise<void> {
  const due = await env.DB.prepare(
    `SELECT w.*, p.state AS pull_state FROM workspaces w
     LEFT JOIN pull_requests p ON p.repo_id = w.repo_id AND p.number = w.pull_number
     WHERE w.fork_repo_id IS NOT NULL AND w.expires_at <= CURRENT_TIMESTAMP
       AND (w.status IN ('merged', 'closed') OR (w.status = 'open') OR (w.status = 'proposed' AND p.state != 'open'))
     LIMIT 20`
  ).all<WorkspaceRow & { pull_state: string | null }>();
  const exec = { waitUntil: (promise: Promise<unknown>) => void promise.catch(() => undefined) } as unknown as ExecutionContext;
  for (const workspace of due.results) {
    const fork = await findRepoById(env, workspace.fork_repo_id!);
    if (fork) await deleteRepository(env, exec, fork);
    await env.DB.prepare(
      "UPDATE workspaces SET fork_repo_id = NULL, status = CASE WHEN status IN ('open', 'proposed') THEN 'closed' ELSE status END WHERE id = ?1"
    ).bind(workspace.id).run();
  }
  await env.DB.prepare("DELETE FROM repo_tokens WHERE expires_at IS NOT NULL AND expires_at < datetime('now', '-1 day')").run();
}

/** Current tip of a workspace branch, or null. */
export async function workspaceTip(env: Env, workspace: WorkspaceRow): Promise<string | null> {
  if (!workspace.fork_repo_id) return null;
  const fork = await findRepoById(env, workspace.fork_repo_id);
  if (!fork) return null;
  const refs = await listRefs(await openRemote(env, fork, "read"));
  return refs.refs.get(branchRef(workspace.branch)) ?? null;
}

