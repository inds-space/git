import { displayName, requireParticipant, requirePermission } from "./auth.ts";
import { branchRef, isValidBranchName, openRemote, readRefs } from "./artifacts.ts";
import { commitJson, comparison } from "./browse.ts";
import { triggerCi } from "./ci/runs.ts";
import { listRefs, pushRefs } from "./gitproto.ts";
import { commitsSince, HistoryLimitError, mergeBase } from "./history.ts";
import { fail, json, readJson, text } from "./http.ts";
import { buildMergeCommit, planMerge, type MergeMethod } from "./merge.ts";
import { ZERO_SHA } from "./objects.ts";
import {
  BODY_MAX,
  canModerate,
  findThread,
  insertNumbered,
  listThreads,
  threadComments,
  TITLE_MAX,
  viewer,
  type ThreadRow,
} from "./threads.ts";
import type { RepoContext } from "./types.ts";

export interface PullRow extends ThreadRow {
  base_branch: string;
  head_branch: string;
  base_sha: string | null;
  head_sha: string | null;
  merge_base_sha: string | null;
  merged_sha: string | null;
  merge_method: MergeMethod | null;
  merged_by: string | null;
  merged_at: string | null;
}

const COMMITTER = { name: "git.inds.space", email: "noreply@inds.space" };

export async function createPull(ctx: RepoContext): Promise<Response> {
  const principal = requireParticipant(ctx);
  const body = await readJson<{ title: string; body: string; base: string; head: string }>(ctx.request);
  const title = text(body.title, "title", TITLE_MAX, { required: true });
  const description = text(body.body, "body", BODY_MAX);
  const base = text(body.base, "base", 200, { required: true });
  const head = text(body.head, "head", 200, { required: true });
  if (!isValidBranchName(base) || !isValidBranchName(head)) throw fail(400, "Invalid branch name");
  if (base === head) throw fail(400, "Base and head must be different branches");

  const refs = await readRefs(ctx.env, ctx.repo);
  const baseSha = refs.refs.get(branchRef(base));
  const headSha = refs.refs.get(branchRef(head));
  if (!baseSha) throw fail(422, `Base branch '${base}' does not exist`);
  if (!headSha) throw fail(422, `Head branch '${head}' does not exist`);

  const existing = await ctx.env.DB.prepare(
    `SELECT number FROM pull_requests WHERE repo_id = ?1 AND base_branch = ?2 AND head_branch = ?3 AND state = 'open'`
  ).bind(ctx.repo.id, base, head).first<{ number: number }>();
  if (existing) throw fail(409, `Pull request #${existing.number} already tracks ${head} into ${base}`, { number: existing.number });

  using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);
  let ancestor: string | null = null;
  try {
    ancestor = await mergeBase(artifact, baseSha, headSha);
  } catch (error) {
    if (!(error instanceof HistoryLimitError)) throw error;
  }
  if (ancestor === headSha) throw fail(422, `${head} has no commits that are not already in ${base}`);

  const item = await insertNumbered<PullRow>(ctx, "pull", {
    author_id: principal.id,
    author_name: displayName(principal),
    title,
    body: description,
    base_branch: base,
    head_branch: head,
    base_sha: baseSha,
    head_sha: headSha,
    merge_base_sha: ancestor,
  });

  ctx.exec.waitUntil(triggerCi(ctx.env, ctx.repo, {
    trigger: "pull_request",
    sha: headSha,
    ref: head,
    filterBranch: base,
    pullRequestNumber: item.number,
    actorId: principal.id,
  }).catch((error) => console.error("PR CI trigger failed", error)));

  return json({ item }, { status: 201 });
}

export async function listPulls(ctx: RepoContext): Promise<Response> {
  return listThreads(ctx, "pull", ["open", "closed", "merged"]);
}

/** Refresh an open PR's recorded branch tips from the live refs. */
async function refreshTips(ctx: RepoContext, pull: PullRow): Promise<PullRow> {
  if (pull.state !== "open") return pull;
  const refs = await readRefs(ctx.env, ctx.repo);
  const baseSha = refs.refs.get(branchRef(pull.base_branch)) ?? null;
  const headSha = refs.refs.get(branchRef(pull.head_branch)) ?? null;
  if (baseSha === pull.base_sha && headSha === pull.head_sha) return pull;
  // Keep the last known head when the branch was deleted, so the diff stays viewable.
  const updated = await ctx.env.DB.prepare(
    `UPDATE pull_requests SET base_sha = COALESCE(?1, base_sha), head_sha = COALESCE(?2, head_sha) WHERE id = ?3 RETURNING *`
  ).bind(baseSha, headSha, pull.id).first<PullRow>();
  return { ...(updated ?? pull), head_branch_missing: !headSha, base_branch_missing: !baseSha } as PullRow;
}

export async function getPull(ctx: RepoContext, number: string): Promise<Response> {
  const pull = await refreshTips(ctx, (await findThread(ctx, "pull", number)) as PullRow);
  const checks = pull.head_sha ? await checkSummary(ctx, pull.head_sha) : [];
  return json({
    item: pull,
    comments: await threadComments(ctx, "pull", pull),
    checks,
    viewer: { ...viewer(ctx, pull), canMerge: canModerate(ctx) },
  });
}

async function checkSummary(ctx: RepoContext, sha: string) {
  const rows = await ctx.env.DB.prepare(
    `SELECT id, trigger, runner, status, created_at, finished_at, error FROM ci_runs
     WHERE repo_id = ?1 AND commit_sha = ?2 ORDER BY created_at DESC LIMIT 10`
  ).bind(ctx.repo.id, sha).all();
  return rows.results;
}

export async function updatePull(ctx: RepoContext, number: string): Promise<Response> {
  const principal = requireParticipant(ctx);
  const pull = (await findThread(ctx, "pull", number)) as PullRow;
  if (pull.author_id !== principal.id && !canModerate(ctx)) throw fail(403, "Only the author or repository writers can edit this");
  if (pull.state === "merged") throw fail(409, "Merged pull requests cannot be edited");

  const body = await readJson<{ title: string; body: string; state: string; base: string }>(ctx.request);
  const title = body.title === undefined ? pull.title : text(body.title, "title", TITLE_MAX, { required: true });
  const description = body.body === undefined ? pull.body : text(body.body, "body", BODY_MAX);
  const state = body.state ?? pull.state;
  if (state !== "open" && state !== "closed") throw fail(400, "state must be open or closed");

  let base = pull.base_branch;
  let baseSha = pull.base_sha;
  let headSha = pull.head_sha;
  if ((body.base !== undefined && body.base !== pull.base_branch) || (state === "open" && pull.state === "closed")) {
    base = body.base ?? pull.base_branch;
    const refs = await readRefs(ctx.env, ctx.repo);
    baseSha = refs.refs.get(branchRef(base)) ?? null;
    headSha = refs.refs.get(branchRef(pull.head_branch)) ?? null;
    if (!baseSha) throw fail(422, `Base branch '${base}' does not exist`);
    if (!headSha) throw fail(422, `Head branch '${pull.head_branch}' no longer exists`);
    if (base === pull.head_branch) throw fail(400, "Base and head must be different branches");
  }

  const item = await ctx.env.DB.prepare(
    `UPDATE pull_requests SET title = ?1, body = ?2, state = ?3, base_branch = ?4, base_sha = ?5, head_sha = ?6,
       closed_at = CASE WHEN ?3 = 'closed' THEN COALESCE(closed_at, CURRENT_TIMESTAMP) ELSE NULL END,
       updated_at = CURRENT_TIMESTAMP
     WHERE id = ?7 RETURNING *`
  ).bind(title, description, state, base, baseSha, headSha, pull.id).first<PullRow>();
  return json({ item });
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
  if (!fresh.base_sha || !fresh.head_sha || (fresh as { head_branch_missing?: boolean }).head_branch_missing) {
    return json({ mergeable: false, reason: "missing_branch" });
  }
  using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);
  const plan = await planMerge(artifact, fresh.base_sha, fresh.head_sha);
  if (plan.status === "clean") return json({ mergeable: true, fastForward: plan.fastForward, base: fresh.base_sha, head: fresh.head_sha });
  if (plan.status === "conflict") return json({ mergeable: false, reason: "conflict", conflicts: plan.conflicts.slice(0, 100) });
  return json({ mergeable: false, reason: plan.status });
}

export async function mergePull(ctx: RepoContext, number: string): Promise<Response> {
  const principal = requirePermission(ctx, "write");
  const pull = (await findThread(ctx, "pull", number)) as PullRow;
  if (pull.state !== "open") throw fail(409, `Pull request is ${pull.state}`);

  const body = await readJson<{ method: string; title: string; message: string; deleteBranch: boolean; expectedHeadSha: string }>(ctx.request);
  const method = (body.method ?? "merge") as MergeMethod;
  if (method !== "merge" && method !== "squash") throw fail(400, "method must be merge or squash");

  const remote = await openRemote(ctx.env, ctx.repo, "write");
  const refs = await listRefs(remote);
  const baseSha = refs.refs.get(branchRef(pull.base_branch));
  const headSha = refs.refs.get(branchRef(pull.head_branch));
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

  let message: string;
  if (method === "squash") {
    const history = await commitsSince(artifact, headSha, plan.mergeBase, 100);
    const subject = text(body.title, "title", TITLE_MAX) || `${pull.title} (#${pull.number})`;
    const details = body.message !== undefined
      ? text(body.message, "message", BODY_MAX)
      : history.commits.reverse().map((commit) => `* ${commit.message.split("\n")[0]}`).join("\n");
    message = details ? `${subject}\n\n${details}` : subject;
  } else {
    const subject = text(body.title, "title", TITLE_MAX) || `Merge pull request #${pull.number} from ${pull.head_branch}`;
    const details = body.message !== undefined ? text(body.message, "message", BODY_MAX) : pull.title;
    message = details ? `${subject}\n\n${details}` : subject;
  }

  const author = { name: displayName(principal), email: principal.email || `${principal.id}@users.noreply.inds.space` };
  const commit = await buildMergeCommit({ plan, method, baseSha, headSha, author, committer: COMMITTER, message });
  const baseRef = branchRef(pull.base_branch);
  const pushed = await pushRefs(remote, [{ ref: baseRef, old: baseSha, new: commit.sha }], commit.pack);
  if (!pushed.ok) {
    throw fail(409, "The base branch moved while merging; try again", { reason: pushed.unpackError ?? pushed.refs.get(baseRef) });
  }

  const item = await ctx.env.DB.prepare(
    `UPDATE pull_requests SET state = 'merged', merged_sha = ?1, merge_method = ?2, merged_by = ?3,
       merged_at = CURRENT_TIMESTAMP, base_sha = ?4, head_sha = ?5, merge_base_sha = ?6, updated_at = CURRENT_TIMESTAMP
     WHERE id = ?7 RETURNING *`
  ).bind(commit.sha, method, displayName(principal), baseSha, headSha, plan.mergeBase, pull.id).first<PullRow>();

  let branchDeleted = false;
  if (body.deleteBranch) {
    const headRef = branchRef(pull.head_branch);
    const result = await pushRefs(remote, [{ ref: headRef, old: headSha, new: ZERO_SHA }], null).catch(() => null);
    branchDeleted = !!result?.ok;
  }

  ctx.exec.waitUntil(afterBranchUpdate(ctx, pull.base_branch, commit.sha, principal.id));
  return json({ item, sha: commit.sha, branchDeleted });
}

/** Run push-triggered CI for a ref the forge itself updated (pushes from Git clients are handled in push.ts). */
async function afterBranchUpdate(ctx: RepoContext, branch: string, sha: string, actorId: string): Promise<void> {
  try {
    await ctx.env.DB.prepare("UPDATE repositories SET updated_at = CURRENT_TIMESTAMP WHERE id = ?1").bind(ctx.repo.id).run();
    await triggerCi(ctx.env, ctx.repo, { trigger: "push", sha, ref: branch, filterBranch: branch, actorId });
  } catch (error) {
    console.error("post-merge CI trigger failed", error);
  }
}
