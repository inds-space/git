import { dispatchMentions, dispatchPull, dispatchPullOpened } from "./agents.ts";
import { displayName, hasPermission, repoPermission, requireArea, requireParticipant, requirePermission } from "./auth.ts";
import { branchRef, isValidBranchName, openRemote, readRefs } from "./artifacts.ts";
import { commitJson, comparison } from "./browse.ts";
import { emptyPack } from "./commits.ts";
import { fetchPack, listRefs, pushRefs, type GitRemote } from "./gitproto.ts";
import { emit, repoJson } from "./hooks.ts";
import { commitsSince, diffTrees, HistoryLimitError, mergeBase } from "./history.ts";
import { fail, json, readJson, text } from "./http.ts";
import { buildMergeCommit, planMerge, rebaseCommits, type MergeMethod } from "./merge.ts";
import { ZERO_SHA } from "./objects.ts";
import { findRepo, findRepoById, repoPath } from "./repos.ts";
import { scheduleIndex } from "./search/index.ts";
import { canPushBranch } from "./tokens.ts";
import {
  BODY_MAX,
  canModerate,
  findThread,
  insertNumbered,
  listThreads,
  TITLE_MAX,
  viewer,
  type ThreadRow,
} from "./threads.ts";
import type { AuthPrincipal, Env, RepoContext, RepoRow } from "./types.ts";
import type { WorkspaceRow } from "./workspaces.ts";

export interface PullRow extends ThreadRow {
  base_branch: string;
  head_branch: string;
  head_repo_id: number | null;
  base_sha: string | null;
  head_sha: string | null;
  merge_base_sha: string | null;
  merged_sha: string | null;
  merge_method: "merge" | "squash" | "rebase" | null;
  merged_by: string | null;
  merged_at: string | null;
  draft: number;
  agent: string | null;
  context: string | null;
  session_url: string | null;
  workspace_id: string | null;
}

const COMMITTER = { name: "git.inds.space", email: "noreply@inds.space" };
const FIXES = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/gi;

function pullRef(number: number): string {
  return `refs/pull/${number}/head`;
}

/** Issue numbers a pull request says it fixes ("Fixes #12"). */
export function fixedIssues(...texts: string[]): number[] {
  const numbers = new Set<number>();
  for (const value of texts) for (const match of value.matchAll(FIXES)) numbers.add(Number(match[1]));
  return [...numbers].slice(0, 20);
}

/**
 * Copy a cross-repository pull request's head commit into the base repository
 * as refs/pull/N/head, so diffs and merges only ever read the base repository.
 */
export async function syncForkHead(env: Env, repo: RepoRow, pull: PullRow, headRepo: RepoRow, headSha: string, baseRemote?: GitRemote): Promise<void> {
  const remote = baseRemote ?? await openRemote(env, repo, "write");
  const baseRefs = await listRefs(remote);
  const current = baseRefs.refs.get(pullRef(pull.number)) ?? ZERO_SHA;
  if (current === headSha) return;
  using artifact = await env.ARTIFACTS.get(repo.artifact_name);
  const present = await artifact.readCommit(headSha).catch(() => null);
  const haves = [...new Set([...baseRefs.refs.values()])].slice(0, 64);
  const pack = present ? null : await fetchPack(await openRemote(env, headRepo, "read"), [headSha], haves);
  const result = await pushRefs(remote, [{ ref: pullRef(pull.number), old: current, new: headSha }], pack ?? await emptyPack());
  if (!result.ok) {
    // A concurrent sync (push hook and page view) may have landed the same head.
    if ((await listRefs(remote)).refs.get(pullRef(pull.number)) === headSha) return;
    throw new Error(`could not sync pull request head: ${result.unpackError ?? result.refs.get(pullRef(pull.number))}`);
  }
}

/** Paths a pull request changes, kept for overlap detection. */
export async function recordFiles(env: Env, repo: RepoRow, pull: PullRow, baseSha: string, headSha: string): Promise<void> {
  using artifact = await env.ARTIFACTS.get(repo.artifact_name);
  let ancestor: string | null = null;
  try {
    ancestor = await mergeBase(artifact, baseSha, headSha, 2000);
  } catch (error) {
    if (!(error instanceof HistoryLimitError)) throw error;
  }
  const [from, to] = await Promise.all([ancestor ? artifact.readCommit(ancestor) : null, artifact.readCommit(headSha)]);
  if (!to) return;
  const changes = await diffTrees(artifact, from?.treeHash ?? null, to.treeHash, 1000);
  const paths = changes.files.flatMap((file) => (file.oldPath && file.oldPath !== file.path ? [file.path, file.oldPath] : [file.path]));
  await env.DB.batch([
    env.DB.prepare("DELETE FROM pull_request_files WHERE pull_request_id = ?1").bind(pull.id),
    ...paths.map((path) => env.DB.prepare("INSERT OR IGNORE INTO pull_request_files (pull_request_id, path) VALUES (?1, ?2)").bind(pull.id, path)),
  ]);
}

async function headRepoOf(env: Env, repo: RepoRow, pull: PullRow): Promise<RepoRow | null> {
  return pull.head_repo_id ? findRepoById(env, pull.head_repo_id) : repo;
}

export async function pullJson(env: Env, repo: RepoRow, pull: PullRow) {
  const headRepo = pull.head_repo_id ? await findRepoById(env, pull.head_repo_id) : null;
  return {
    ...pull,
    draft: !!pull.draft,
    head_repository: pull.head_repo_id ? (headRepo ? repoPath(headRepo) : null) : repoPath(repo),
    cross_repository: !!pull.head_repo_id,
  };
}

export async function createPull(ctx: RepoContext): Promise<Response> {
  const principal = requireParticipant(ctx);
  requireArea(ctx, "pulls");
  const body = await readJson<{
    title: string; body: string; base: string; head: string; headRepo: string; workspace: string;
    draft: boolean; context: string; sessionUrl: string; agent: string;
  }>(ctx.request);
  const title = text(body.title, "title", TITLE_MAX, { required: true });
  const description = text(body.body, "body", BODY_MAX);
  const context = text(body.context, "context", BODY_MAX) || null;
  const sessionUrl = body.sessionUrl ? text(body.sessionUrl, "sessionUrl", 500) : null;
  if (sessionUrl && !/^https:\/\//.test(sessionUrl)) throw fail(400, "sessionUrl must be an https URL");
  const base = text(body.base, "base", 200) || ctx.repo.default_branch;
  if (!isValidBranchName(base)) throw fail(400, "Invalid base branch");

  // Where the head lives: this repository, a fork, or an agent workspace.
  let headRepo: RepoRow = ctx.repo;
  let head = typeof body.head === "string" ? body.head.trim() : "";
  let workspace: WorkspaceRow | null = null;
  if (body.workspace) {
    workspace = await ctx.env.DB.prepare("SELECT * FROM workspaces WHERE id = ?1 AND repo_id = ?2").bind(body.workspace, ctx.repo.id).first<WorkspaceRow>();
    if (!workspace || !workspace.fork_repo_id) throw fail(404, "Unknown workspace");
    if (workspace.status !== "open") throw fail(409, `Workspace is ${workspace.status}`);
    headRepo = (await findRepoById(ctx.env, workspace.fork_repo_id))!;
    head = head || workspace.branch;
  } else if (body.headRepo) {
    const [owner, name] = String(body.headRepo).split("/");
    const found = owner && name ? await findRepo(ctx.env, owner, name) : null;
    if (!found || found.parent_id !== ctx.repo.id) throw fail(422, "headRepo must be a fork of this repository");
    headRepo = found;
  }
  if (!head || !isValidBranchName(head)) throw fail(400, "head must be a branch name");
  if (headRepo.id === ctx.repo.id && base === head) throw fail(400, "Base and head must be different branches");
  if (headRepo.id !== ctx.repo.id && !hasPermission(headRepo, await repoPermission(ctx.env, headRepo, principal), "read")) {
    throw fail(404, "Head repository not found");
  }

  const refs = await readRefs(ctx.env, ctx.repo);
  const baseSha = refs.refs.get(branchRef(base));
  if (!baseSha) throw fail(422, `Base branch '${base}' does not exist`);
  const headRefs = headRepo.id === ctx.repo.id ? refs : await readRefs(ctx.env, headRepo);
  const headSha = headRefs.refs.get(branchRef(head));
  if (!headSha) throw fail(422, `Head branch '${head}' does not exist`);
  if (headSha === baseSha) throw fail(422, `${head} has no commits that are not already in ${base}`);

  const existing = await ctx.env.DB.prepare(
    `SELECT number FROM pull_requests WHERE repo_id = ?1 AND base_branch = ?2 AND head_branch = ?3
       AND COALESCE(head_repo_id, 0) = ?4 AND state = 'open'`
  ).bind(ctx.repo.id, base, head, headRepo.id === ctx.repo.id ? 0 : headRepo.id).first<{ number: number }>();
  if (existing) throw fail(409, `Pull request #${existing.number} already tracks ${head} into ${base}`, { number: existing.number });

  let item = await insertNumbered<PullRow>(ctx, "pull", {
    author_id: principal.id,
    author_name: displayName(principal),
    title,
    body: description,
    base_branch: base,
    head_branch: head,
    head_repo_id: headRepo.id === ctx.repo.id ? null : headRepo.id,
    base_sha: baseSha,
    head_sha: headSha,
    draft: body.draft ? 1 : 0,
    agent: principal.agent ?? workspace?.agent ?? null,
    context,
    session_url: sessionUrl,
    workspace_id: workspace?.id ?? null,
  });

  try {
    if (item.head_repo_id) await syncForkHead(ctx.env, ctx.repo, item, headRepo, headSha);
  } catch (error) {
    await ctx.env.DB.prepare("DELETE FROM pull_requests WHERE id = ?1").bind(item.id).run();
    throw error;
  }

  using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);
  try {
    const ancestor = await mergeBase(artifact, baseSha, headSha);
    if (ancestor === headSha) {
      await ctx.env.DB.prepare("DELETE FROM pull_requests WHERE id = ?1").bind(item.id).run();
      throw fail(422, `${head} has no commits that are not already in ${base}`);
    }
    item = (await ctx.env.DB.prepare("UPDATE pull_requests SET merge_base_sha = ?1 WHERE id = ?2 RETURNING *").bind(ancestor, item.id).first<PullRow>())!;
  } catch (error) {
    if (!(error instanceof HistoryLimitError)) throw error;
  }

  if (workspace) {
    await ctx.env.DB.prepare("UPDATE workspaces SET status = 'proposed', pull_number = ?1, updated_at = CURRENT_TIMESTAMP WHERE id = ?2")
      .bind(item.number, workspace.id).run();
  }

  const payload = await pullJson(ctx.env, ctx.repo, item);
  ctx.exec.waitUntil((async () => {
    await recordFiles(ctx.env, ctx.repo, item, baseSha, headSha).catch((error) => console.error("PR file index failed", error));
    await dispatchPullOpened(ctx.env, ctx.repo, item, principal);
    await dispatchMentions(ctx.env, ctx.repo, principal, `${title}\n${description}`, { pull: item });
  })());
  emit(ctx.env, ctx.exec, ctx.repo, "pull_request", "opened", { pull_request: payload }, principal);
  return json({ item: payload }, { status: 201 });
}

export async function listPulls(ctx: RepoContext): Promise<Response> {
  return listThreads(ctx, "pull", ["open", "closed", "merged"]);
}

/** Refresh an open pull request's branch tips from the live refs. */
async function refreshTips(ctx: RepoContext, pull: PullRow): Promise<PullRow & { head_branch_missing?: boolean; base_branch_missing?: boolean }> {
  if (pull.state !== "open") return pull;
  const refs = await readRefs(ctx.env, ctx.repo);
  const baseSha = refs.refs.get(branchRef(pull.base_branch)) ?? null;
  let headSha: string | null;
  const headRepo = await headRepoOf(ctx.env, ctx.repo, pull);
  if (pull.head_repo_id) {
    headSha = headRepo ? (await readRefs(ctx.env, headRepo)).refs.get(branchRef(pull.head_branch)) ?? null : null;
    if (headSha && headSha !== pull.head_sha && headRepo) await syncForkHead(ctx.env, ctx.repo, pull, headRepo, headSha);
  } else {
    headSha = refs.refs.get(branchRef(pull.head_branch)) ?? null;
  }
  if (baseSha === pull.base_sha && headSha === pull.head_sha) return pull;
  // Keep the last known head when the branch was deleted, so the diff stays viewable.
  const updated = await ctx.env.DB.prepare(
    `UPDATE pull_requests SET base_sha = COALESCE(?1, base_sha), head_sha = COALESCE(?2, head_sha) WHERE id = ?3 RETURNING *`
  ).bind(baseSha, headSha, pull.id).first<PullRow>();
  if (headSha && headSha !== pull.head_sha && baseSha) {
    ctx.exec.waitUntil(recordFiles(ctx.env, ctx.repo, updated!, baseSha, headSha).catch(() => undefined));
  }
  return { ...(updated ?? pull), head_branch_missing: !headSha, base_branch_missing: !baseSha };
}

async function reviewsOf(env: Env, pull: PullRow) {
  const rows = await env.DB.prepare(
    "SELECT id, author_id, author_name, state, body, commit_sha, created_at FROM pull_request_reviews WHERE pull_request_id = ?1 ORDER BY id"
  ).bind(pull.id).all();
  return rows.results;
}

export async function getPull(ctx: RepoContext, number: string): Promise<Response> {
  const pull = await refreshTips(ctx, (await findThread(ctx, "pull", number)) as PullRow);
  const comments = await ctx.env.DB.prepare(
    `SELECT id, author_id, author_name, body, path, line, side, commit_sha, review_id, in_reply_to, created_at, updated_at
     FROM pull_request_comments WHERE pull_request_id = ?1 ORDER BY id LIMIT 2000`
  ).bind(pull.id).all();
  return json({
    item: await pullJson(ctx.env, ctx.repo, pull),
    comments: comments.results,
    reviews: await reviewsOf(ctx.env, pull),
    viewer: { ...viewer(ctx, pull), canMerge: canModerate(ctx) && !ctx.repo.archived },
  });
}

export async function updatePull(ctx: RepoContext, number: string): Promise<Response> {
  const principal = requireParticipant(ctx);
  requireArea(ctx, "pulls");
  const pull = (await findThread(ctx, "pull", number)) as PullRow;
  if (pull.author_id !== principal.id && !canModerate(ctx)) throw fail(403, "Only the author or repository writers can edit this");
  if (pull.state === "merged") throw fail(409, "Merged pull requests cannot be edited");

  const body = await readJson<{ title: string; body: string; state: string; base: string; draft: boolean; context: string }>(ctx.request);
  const title = body.title === undefined ? pull.title : text(body.title, "title", TITLE_MAX, { required: true });
  const description = body.body === undefined ? pull.body : text(body.body, "body", BODY_MAX);
  const context = body.context === undefined ? pull.context : text(body.context, "context", BODY_MAX);
  const state = body.state ?? pull.state;
  if (state !== "open" && state !== "closed") throw fail(400, "state must be open or closed");
  const draft = body.draft === undefined ? pull.draft : body.draft ? 1 : 0;

  let base = pull.base_branch;
  let baseSha = pull.base_sha;
  if ((body.base !== undefined && body.base !== pull.base_branch) || (state === "open" && pull.state === "closed")) {
    base = body.base ?? pull.base_branch;
    const refs = await readRefs(ctx.env, ctx.repo);
    baseSha = refs.refs.get(branchRef(base)) ?? null;
    if (!baseSha) throw fail(422, `Base branch '${base}' does not exist`);
    if (!pull.head_repo_id && base === pull.head_branch) throw fail(400, "Base and head must be different branches");
  }

  const item = await ctx.env.DB.prepare(
    `UPDATE pull_requests SET title = ?1, body = ?2, state = ?3, base_branch = ?4, base_sha = ?5, draft = ?6, context = ?7,
       closed_at = CASE WHEN ?3 = 'closed' THEN COALESCE(closed_at, CURRENT_TIMESTAMP) ELSE NULL END,
       updated_at = CURRENT_TIMESTAMP
     WHERE id = ?8 RETURNING *`
  ).bind(title, description, state, base, baseSha, draft, context, pull.id).first<PullRow>();
  if (state !== pull.state) {
    emit(ctx.env, ctx.exec, ctx.repo, "pull_request", state === "closed" ? "closed" : "reopened", { pull_request: await pullJson(ctx.env, ctx.repo, item!) }, principal);
    if (state === "closed" && pull.workspace_id) {
      await ctx.env.DB.prepare("UPDATE workspaces SET status = 'closed', expires_at = datetime('now', '+1 day') WHERE id = ?1").bind(pull.workspace_id).run();
    }
  } else if (draft !== pull.draft && !draft) {
    emit(ctx.env, ctx.exec, ctx.repo, "pull_request", "ready_for_review", { pull_request: await pullJson(ctx.env, ctx.repo, item!) }, principal);
  }
  return json({ item: await pullJson(ctx.env, ctx.repo, item!) });
}

/** Tips to compare: live branches while open, recorded shas once merged or closed. */
async function comparisonTips(ctx: RepoContext, pull: PullRow): Promise<{ base: string; head: string }> {
  if (pull.state === "merged" && pull.merge_base_sha && pull.head_sha) {
    return { base: pull.merge_base_sha, head: pull.head_sha };
  }
  const fresh = await refreshTips(ctx, pull);
  if (!fresh.base_sha || !fresh.head_sha) throw fail(409, "Branch information is unavailable");
  return { base: fresh.base_sha, head: fresh.head_sha };
}

export async function pullFiles(ctx: RepoContext, number: string): Promise<Response> {
  const pull = (await findThread(ctx, "pull", number)) as PullRow;
  const tips = await comparisonTips(ctx, pull);
  using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);
  const result = await comparison(artifact, tips.base, tips.head);
  return json({ files: result.files, truncated: result.truncated, mergeBase: result.mergeBase, base: tips.base, head: tips.head });
}

export async function pullCommits(ctx: RepoContext, number: string): Promise<Response> {
  const pull = (await findThread(ctx, "pull", number)) as PullRow;
  const tips = await comparisonTips(ctx, pull);
  using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);
  let ancestor: string | null = pull.state === "merged" ? tips.base : null;
  if (!ancestor) {
    try {
      ancestor = await mergeBase(artifact, tips.base, tips.head);
    } catch (error) {
      if (!(error instanceof HistoryLimitError)) throw error;
    }
  }
  const history = await commitsSince(artifact, tips.head, ancestor);
  return json({ commits: history.commits.map(commitJson), truncated: history.truncated });
}

export async function pullMergeability(ctx: RepoContext, number: string): Promise<Response> {
  const pull = (await findThread(ctx, "pull", number)) as PullRow;
  if (pull.state !== "open") return json({ mergeable: false, reason: pull.state });
  const fresh = await refreshTips(ctx, pull);
  if (!fresh.base_sha || !fresh.head_sha || fresh.head_branch_missing) return json({ mergeable: false, reason: "missing_branch" });
  using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);
  const plan = await planMerge(artifact, fresh.base_sha, fresh.head_sha);
  const approvals = await ctx.env.DB.prepare(
    `SELECT state, COUNT(*) AS n FROM (
       SELECT author_id, state FROM pull_request_reviews WHERE pull_request_id = ?1 AND state != 'commented'
       AND id IN (SELECT MAX(id) FROM pull_request_reviews WHERE pull_request_id = ?1 AND state != 'commented' GROUP BY author_id)
     ) GROUP BY state`
  ).bind(pull.id).all<{ state: string; n: number }>();
  const reviews = Object.fromEntries(approvals.results.map((row) => [row.state, row.n]));
  const base = { draft: !!pull.draft, reviews, base: fresh.base_sha, head: fresh.head_sha };
  if (plan.status === "clean") return json({ ...base, mergeable: true, fastForward: plan.fastForward, methods: ["merge", "squash", "rebase"] });
  if (plan.status === "conflict") return json({ ...base, mergeable: false, reason: "conflict", conflicts: plan.conflicts.slice(0, 100) });
  return json({ ...base, mergeable: false, reason: plan.status });
}

export async function mergePull(ctx: RepoContext, number: string): Promise<Response> {
  const principal = requirePermission(ctx, "write");
  requireArea(ctx, "pulls");
  const pull = (await findThread(ctx, "pull", number)) as PullRow;
  if (pull.state !== "open") throw fail(409, `Pull request is ${pull.state}`);
  if (pull.draft) throw fail(409, "Draft pull requests cannot be merged; mark it ready for review first");
  if (!canPushBranch(principal, pull.base_branch)) throw fail(403, `This credential may not update ${pull.base_branch}`);

  const body = await readJson<{ method: string; title: string; message: string; deleteBranch: boolean; expectedHeadSha: string }>(ctx.request);
  const method = (body.method ?? "merge") as MergeMethod | "rebase";
  if (method !== "merge" && method !== "squash" && method !== "rebase") throw fail(400, "method must be merge, squash or rebase");

  const remote = await openRemote(ctx.env, ctx.repo, "write");
  const refs = await listRefs(remote);
  const baseSha = refs.refs.get(branchRef(pull.base_branch));
  let headSha: string | undefined;
  const headRepo = await headRepoOf(ctx.env, ctx.repo, pull);
  if (pull.head_repo_id) {
    headSha = headRepo ? (await readRefs(ctx.env, headRepo)).refs.get(branchRef(pull.head_branch)) : undefined;
    if (headSha && headRepo) await syncForkHead(ctx.env, ctx.repo, pull, headRepo, headSha, remote);
  } else {
    headSha = refs.refs.get(branchRef(pull.head_branch));
  }
  if (!baseSha || !headSha) throw fail(409, "The base or head branch no longer exists");
  if (body.expectedHeadSha && body.expectedHeadSha !== headSha) {
    throw fail(409, "The head branch changed since you last looked; review the new commits and try again", { head: headSha });
  }

  using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);
  const plan = await planMerge(artifact, baseSha, headSha);
  if (plan.status === "up_to_date") throw fail(409, "Nothing to merge: the base branch already contains these commits");
  if (plan.status === "too_large") throw fail(422, "These branches have diverged too far to merge here; merge locally and push");
  if (plan.status === "conflict") {
    throw fail(409, "This branch has conflicts that must be resolved locally", { conflicts: plan.conflicts.slice(0, 100) });
  }

  let newSha: string;
  let pack: Uint8Array;
  if (method === "rebase") {
    const rebased = await rebaseCommits({ reader: artifact, baseSha, headSha, mergeBase: plan.mergeBase, committer: COMMITTER });
    if (rebased.status === "conflict") throw fail(409, `Commit ${rebased.commit.slice(0, 12)} conflicts when rebased; use merge or squash, or rebase locally`, { conflicts: rebased.conflicts });
    if (rebased.status === "unsupported") throw fail(422, `Cannot rebase: ${rebased.reason}`);
    newSha = rebased.sha;
    pack = rebased.pack;
  } else {
    let message: string;
    if (method === "squash") {
      const history = await commitsSince(artifact, headSha, plan.mergeBase, 100);
      const subject = text(body.title, "title", TITLE_MAX) || `${pull.title} (#${pull.number})`;
      const details = body.message !== undefined
        ? text(body.message, "message", BODY_MAX)
        : history.commits.reverse().map((commit) => `* ${commit.message.split("\n")[0]}`).join("\n");
      message = details ? `${subject}\n\n${details}` : subject;
    } else {
      const subject = text(body.title, "title", TITLE_MAX) || `Merge pull request #${pull.number} from ${pull.head_repo_id && headRepo ? `${headRepo.owner_slug}:` : ""}${pull.head_branch}`;
      const details = body.message !== undefined ? text(body.message, "message", BODY_MAX) : pull.title;
      message = details ? `${subject}\n\n${details}` : subject;
    }
    const author = principal.authType === "repo_token"
      ? { name: displayName(principal), email: `${displayName(principal)}@agents.noreply.inds.space` }
      : { name: displayName(principal), email: principal.email || `${principal.id}@users.noreply.inds.space` };
    const commit = await buildMergeCommit({ plan, method, baseSha, headSha, author, committer: COMMITTER, message });
    newSha = commit.sha;
    pack = commit.pack;
  }

  const baseRef = branchRef(pull.base_branch);
  const pushed = await pushRefs(remote, [{ ref: baseRef, old: baseSha, new: newSha }], pack);
  if (!pushed.ok) {
    throw fail(409, "The base branch moved while merging; try again", { reason: pushed.unpackError ?? pushed.refs.get(baseRef) });
  }

  const item = await ctx.env.DB.prepare(
    `UPDATE pull_requests SET state = 'merged', merged_sha = ?1, merge_method = ?2, merged_by = ?3,
       merged_at = CURRENT_TIMESTAMP, base_sha = ?4, head_sha = ?5, merge_base_sha = ?6, updated_at = CURRENT_TIMESTAMP
     WHERE id = ?7 RETURNING *`
  ).bind(newSha, method, displayName(principal), baseSha, headSha, plan.mergeBase, pull.id).first<PullRow>();

  let branchDeleted = false;
  if (body.deleteBranch && !pull.head_repo_id && pull.head_branch !== ctx.repo.default_branch) {
    const headRef = branchRef(pull.head_branch);
    const result = await pushRefs(remote, [{ ref: headRef, old: headSha, new: ZERO_SHA }], null).catch(() => null);
    branchDeleted = !!result?.ok;
  }
  if (pull.workspace_id) {
    await ctx.env.DB.prepare("UPDATE workspaces SET status = 'merged', updated_at = CURRENT_TIMESTAMP, expires_at = datetime('now', '+1 day') WHERE id = ?1")
      .bind(pull.workspace_id).run();
  }

  // Close issues the pull request says it fixes (and the workspace's issue).
  const workspaceIssue = pull.workspace_id
    ? (await ctx.env.DB.prepare("SELECT issue_number FROM workspaces WHERE id = ?1").bind(pull.workspace_id).first<{ issue_number: number | null }>())?.issue_number
    : null;
  const closing = [...new Set([...fixedIssues(pull.title, pull.body), ...(workspaceIssue ? [workspaceIssue] : [])])];
  if (closing.length) {
    await ctx.env.DB.prepare(
      `UPDATE issues SET state = 'closed', closed_at = COALESCE(closed_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP
       WHERE repo_id = ?1 AND state = 'open' AND number IN (${closing.map((_, i) => `?${i + 2}`).join(",")})`
    ).bind(ctx.repo.id, ...closing).run();
  }

  const payload = await pullJson(ctx.env, ctx.repo, item!);
  emit(ctx.env, ctx.exec, ctx.repo, "pull_request", "merged", { pull_request: payload, closed_issues: closing }, principal);
  emit(ctx.env, ctx.exec, ctx.repo, "push", null, {
    ref: baseRef, before: baseSha, after: newSha, pusher: displayName(principal), via: "merge",
  }, principal);
  ctx.exec.waitUntil(afterMerge(ctx.env, ctx.repo, pull.base_branch, newSha));
  return json({ item: payload, sha: newSha, branchDeleted, closedIssues: closing });
}

async function afterMerge(env: Env, repo: RepoRow, branch: string, sha: string): Promise<void> {
  await env.DB.prepare("UPDATE repositories SET updated_at = CURRENT_TIMESTAMP, pushed_at = CURRENT_TIMESTAMP WHERE id = ?1").bind(repo.id).run();
  if (branch === repo.default_branch) {
    await scheduleIndex(env, repo, sha).catch((error) => console.error("index scheduling failed", error));
  }
}

// Reviews and line comments.

const REVIEW_STATES = ["approved", "changes_requested", "commented"] as const;

export async function createReview(ctx: RepoContext, number: string): Promise<Response> {
  const principal = requireParticipant(ctx);
  requireArea(ctx, "pulls");
  const pull = (await findThread(ctx, "pull", number)) as PullRow;
  if (pull.state !== "open") throw fail(409, `Pull request is ${pull.state}`);
  const body = await readJson<{ state: string; body: string; comments: Array<{ path: string; line: number; side: string; body: string }> }>(ctx.request, 512 * 1024);
  const state = (body.state ?? "commented") as (typeof REVIEW_STATES)[number];
  if (!REVIEW_STATES.includes(state)) throw fail(400, "state must be approved, changes_requested or commented");
  if (state !== "commented") {
    if (!hasPermission(ctx.repo, ctx.permission, "write") && principal.authType !== "repo_token") throw fail(403, "Only repository writers can approve or request changes");
    if (pull.author_id === principal.id) throw fail(422, "You cannot approve or request changes on your own pull request");
  }
  const reviewBody = text(body.body, "body", BODY_MAX);
  const comments = Array.isArray(body.comments) ? body.comments.slice(0, 100) : [];
  if (state === "changes_requested" && !reviewBody && !comments.length) throw fail(400, "Explain the requested changes in the body or comments");

  const review = await ctx.env.DB.prepare(
    `INSERT INTO pull_request_reviews (pull_request_id, author_id, author_name, state, body, commit_sha)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6) RETURNING *`
  ).bind(pull.id, principal.id, displayName(principal), state, reviewBody, pull.head_sha).first<{ id: number }>();
  const inserted = [];
  for (const comment of comments) {
    inserted.push(await insertLineComment(ctx, pull, principal, { ...comment, reviewId: review!.id }));
  }
  await ctx.env.DB.prepare("UPDATE pull_requests SET updated_at = CURRENT_TIMESTAMP WHERE id = ?1").bind(pull.id).run();

  emit(ctx.env, ctx.exec, ctx.repo, "pull_request_review", state, { review: { ...review, comments: inserted }, pull_request: await pullJson(ctx.env, ctx.repo, pull) }, principal);
  if (state === "changes_requested" && pull.agent && principal.agent !== pull.agent) {
    ctx.exec.waitUntil(dispatchPull(ctx.env, ctx.repo, pull, pull.agent, "changes_requested", principal, {
      review: { state, body: reviewBody, comments: inserted },
    }).then(() => undefined).catch((error) => console.error("agent dispatch failed", error)));
  }
  if (reviewBody) ctx.exec.waitUntil(dispatchMentions(ctx.env, ctx.repo, principal, reviewBody, { pull }).catch(() => undefined));
  return json({ review: { ...review, comments: inserted } }, { status: 201 });
}

async function insertLineComment(
  ctx: RepoContext,
  pull: PullRow,
  principal: AuthPrincipal,
  input: { path?: unknown; line?: unknown; side?: unknown; body?: unknown; reviewId?: number | null; inReplyTo?: unknown }
) {
  const content = text(input.body, "body", BODY_MAX, { required: true });
  let path: string | null = null;
  let line: number | null = null;
  let side: "old" | "new" | null = null;
  let inReplyTo: number | null = null;
  if (input.inReplyTo != null) {
    const parent = await ctx.env.DB.prepare("SELECT id, path, line, side FROM pull_request_comments WHERE id = ?1 AND pull_request_id = ?2")
      .bind(Number(input.inReplyTo), pull.id).first<{ id: number; path: string | null; line: number | null; side: "old" | "new" | null }>();
    if (!parent) throw fail(404, "Unknown comment to reply to");
    inReplyTo = parent.id;
    path = parent.path;
    line = parent.line;
    side = parent.side;
  } else if (input.path != null) {
    path = text(input.path, "path", 1000, { required: true });
    line = Number(input.line);
    if (!Number.isSafeInteger(line) || line < 1) throw fail(400, "line must be a positive line number");
    side = input.side === "old" ? "old" : "new";
  }
  return ctx.env.DB.prepare(
    `INSERT INTO pull_request_comments (pull_request_id, author_id, author_name, body, path, line, side, commit_sha, review_id, in_reply_to)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
     RETURNING id, author_id, author_name, body, path, line, side, commit_sha, review_id, in_reply_to, created_at, updated_at`
  ).bind(pull.id, principal.id, displayName(principal), content, path, line, side, path ? pull.head_sha : null, input.reviewId ?? null, inReplyTo).first();
}

/** A pull request comment: general, on a line (path + line + side), or a reply (inReplyTo). */
export async function addPullComment(ctx: RepoContext, number: string): Promise<Response> {
  const principal = requireParticipant(ctx);
  requireArea(ctx, "pulls");
  const pull = (await findThread(ctx, "pull", number)) as PullRow;
  const body = await readJson<{ body: string; path: string; line: number; side: string; inReplyTo: number }>(ctx.request);
  const comment = await insertLineComment(ctx, pull, principal, body);
  await ctx.env.DB.prepare("UPDATE pull_requests SET updated_at = CURRENT_TIMESTAMP WHERE id = ?1").bind(pull.id).run();
  emit(ctx.env, ctx.exec, ctx.repo, "pull_request_comment", "created", { comment, pull_request: await pullJson(ctx.env, ctx.repo, pull) }, principal);
  ctx.exec.waitUntil(dispatchMentions(ctx.env, ctx.repo, principal, String(body.body ?? ""), { pull }).catch(() => undefined));
  return json({ comment }, { status: 201 });
}

/** Ask an agent to review a pull request. */
export async function requestAgentReview(ctx: RepoContext, number: string): Promise<Response> {
  const principal = requirePermission(ctx, "write");
  const pull = (await findThread(ctx, "pull", number)) as PullRow;
  if (pull.state !== "open") throw fail(409, `Pull request is ${pull.state}`);
  const body = await readJson<{ agent: string }>(ctx.request);
  const agent = text(body.agent, "agent", 39, { required: true }).toLowerCase();
  const result = await dispatchPull(ctx.env, ctx.repo, pull, agent, "review_requested", principal);
  if (!result) throw fail(404, `No agent named ${agent} accepts review requests here`);
  return json({ dispatched: result });
}

export { repoJson };
