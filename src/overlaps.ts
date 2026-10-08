import { branchRef, normalizePath, readRefs } from "./artifacts.ts";
import { diffTrees, HistoryLimitError, mergeBase } from "./history.ts";
import { fail, json } from "./http.ts";
import { findRepoById } from "./repos.ts";
import type { Env, RepoContext } from "./types.ts";
import type { WorkspaceRow } from "./workspaces.ts";

// Many agents work on one repository at once. Before a large edit, an agent
// (or a person) asks which open pull requests and active workspaces already
// touch the same files, and coordinates instead of producing conflicts.

const MAX_WORKSPACES = 15;

interface ActiveWork {
  kind: "pull_request" | "workspace";
  number?: number;
  workspace?: string;
  title: string;
  agent: string | null;
  author?: string;
  branch: string;
  files: string[];
}

/** Paths in `files` that `wanted` covers: exact files, or anything under a directory ("src/"). */
export function overlapping(files: string[], wanted: string[]): string[] {
  if (!wanted.length) return files;
  return files.filter((file) => wanted.some((path) => file === path || file.startsWith(path.endsWith("/") ? path : `${path}/`)));
}

/** Files a workspace branch changed since it forked from its base branch. */
async function workspaceFiles(env: Env, workspace: WorkspaceRow): Promise<string[] | null> {
  if (!workspace.fork_repo_id) return null;
  const fork = await findRepoById(env, workspace.fork_repo_id);
  if (!fork) return null;
  const refs = await readRefs(env, fork);
  const tip = refs.refs.get(branchRef(workspace.branch));
  const base = refs.refs.get(branchRef(workspace.base_branch));
  if (!tip || !base || tip === base) return [];
  using artifact = await env.ARTIFACTS.get(fork.artifact_name);
  let ancestor: string | null;
  try {
    ancestor = await mergeBase(artifact, base, tip, 500);
  } catch (error) {
    if (error instanceof HistoryLimitError) return null;
    throw error;
  }
  const [from, to] = await Promise.all([ancestor ? artifact.readCommit(ancestor) : null, artifact.readCommit(tip)]);
  if (!to) return null;
  const changes = await diffTrees(artifact, from?.treeHash ?? null, to.treeHash, 500, false);
  return changes.files.map((file) => file.path);
}

/**
 * GET /overlaps?paths=a,b/&exclude=<workspace or #pr> — open pull requests
 * and workspaces that change those paths. Without paths, all active work.
 */
export async function getOverlaps(ctx: RepoContext): Promise<Response> {
  const raw = ctx.url.searchParams.get("paths") ?? "";
  const wanted = raw.split(",").map((path) => path.trim()).filter(Boolean).slice(0, 100).map((path) => {
    const normalized = normalizePath(path);
    return path.endsWith("/") && normalized ? `${normalized}/` : normalized;
  });
  if (raw && !wanted.length) throw fail(400, "paths must list files or directories");
  const exclude = ctx.url.searchParams.get("exclude") ?? "";

  const work: ActiveWork[] = [];
  const pulls = await ctx.env.DB.prepare(
    `SELECT id, number, title, agent, author_name, head_branch, workspace_id FROM pull_requests
     WHERE repo_id = ?1 AND state = 'open' ORDER BY updated_at DESC LIMIT 100`
  ).bind(ctx.repo.id).all<{ id: number; number: number; title: string; agent: string | null; author_name: string; head_branch: string; workspace_id: string | null }>();
  const proposed = new Set<string>();
  for (const pull of pulls.results) {
    if (pull.workspace_id) proposed.add(pull.workspace_id);
    if (exclude === `#${pull.number}` || (pull.workspace_id && exclude === pull.workspace_id)) continue;
    const files = await ctx.env.DB.prepare("SELECT path FROM pull_request_files WHERE pull_request_id = ?1 LIMIT 2000")
      .bind(pull.id).all<{ path: string }>();
    const hits = overlapping(files.results.map((row) => row.path), wanted);
    if (hits.length) {
      work.push({ kind: "pull_request", number: pull.number, title: pull.title, agent: pull.agent, author: pull.author_name, branch: pull.head_branch, files: hits.slice(0, 200) });
    }
  }

  const workspaces = await ctx.env.DB.prepare(
    "SELECT * FROM workspaces WHERE repo_id = ?1 AND status = 'open' ORDER BY updated_at DESC LIMIT ?2"
  ).bind(ctx.repo.id, MAX_WORKSPACES).all<WorkspaceRow>();
  let unknown = 0;
  await Promise.all(workspaces.results.filter((ws) => !proposed.has(ws.id) && ws.id !== exclude).map(async (workspace) => {
    const files = await workspaceFiles(ctx.env, workspace).catch(() => null);
    if (files === null) {
      unknown++;
      return;
    }
    const hits = overlapping(files, wanted);
    if (hits.length) {
      work.push({ kind: "workspace", workspace: workspace.id, title: workspace.task, agent: workspace.agent, branch: workspace.branch, files: hits.slice(0, 200) });
    }
  }));

  return json({ paths: wanted, overlaps: work, conflictFree: work.length === 0, workspacesNotChecked: unknown });
}
