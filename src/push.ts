import { displayName } from "./auth.ts";
import { openRemote, shortRefName } from "./artifacts.ts";
import { listRefs, type RefAdvertisement } from "./gitproto.ts";
import { emit } from "./hooks.ts";
import { HistoryLimitError, mergeBase } from "./history.ts";
import { ZERO_SHA } from "./objects.ts";
import { pullJson, recordFiles, syncForkHead, type PullRow } from "./pulls.ts";
import { findRepoById } from "./repos.ts";
import { scheduleIndex } from "./search/index.ts";
import type { AuthPrincipal, Env, RepoRow } from "./types.ts";

const MAX_REFS_PER_PUSH = 10;

interface RefChange {
  ref: string;
  before: string;
  after: string;
}

/** Refs that differ between two advertisements, deletions included. */
export function changedRefs(before: RefAdvertisement, after: RefAdvertisement): RefChange[] {
  const changes: RefChange[] = [];
  for (const [ref, sha] of after.refs) {
    const old = before.refs.get(ref) ?? ZERO_SHA;
    if (old !== sha) changes.push({ ref, before: old, after: sha });
  }
  for (const [ref, sha] of before.refs) {
    if (!after.refs.has(ref)) changes.push({ ref, before: sha, after: ZERO_SHA });
  }
  return changes.filter((change) => change.ref.startsWith("refs/heads/") || change.ref.startsWith("refs/tags/"));
}

/**
 * Runs after a client push is applied: emits push events, keeps pull request
 * heads current (in this repository and in the repositories this one proposes
 * changes to), notices pull requests merged by push, and reindexes the
 * default branch.
 */
export async function afterPush(
  env: Env,
  exec: ExecutionContext,
  repo: RepoRow,
  before: RefAdvertisement,
  principal: AuthPrincipal | null
): Promise<void> {
  // A fresh token: the push may have outlived the one it used.
  const after = await listRefs(await openRemote(env, repo, "read"));
  const changes = changedRefs(before, after);

  const statements = [env.DB.prepare("UPDATE repositories SET updated_at = CURRENT_TIMESTAMP, pushed_at = CURRENT_TIMESTAMP WHERE id = ?1").bind(repo.id)];
  // The first push to an empty repository decides the default branch when the configured one was not pushed.
  let defaultBranch = repo.default_branch;
  if (!after.refs.has(`refs/heads/${repo.default_branch}`)) {
    const candidate = after.head && after.refs.has(after.head)
      ? after.head
      : [...after.refs.keys()].find((ref) => ref.startsWith("refs/heads/"));
    if (candidate && !before.refs.size) {
      defaultBranch = shortRefName(candidate);
      statements.push(env.DB.prepare("UPDATE repositories SET default_branch = ?1 WHERE id = ?2").bind(defaultBranch, repo.id));
    }
  }
  await env.DB.batch(statements);
  if (!changes.length) return;

  const pusher = principal ? displayName(principal) : null;
  for (const change of changes.slice(0, MAX_REFS_PER_PUSH)) {
    emit(env, exec, repo, "push", null, {
      ref: change.ref,
      before: change.before,
      after: change.after,
      created: change.before === ZERO_SHA,
      deleted: change.after === ZERO_SHA,
      pusher,
    }, principal);
  }

  const tasks: Promise<unknown>[] = [];
  for (const change of changes.slice(0, MAX_REFS_PER_PUSH)) {
    if (!change.ref.startsWith("refs/heads/") || change.after === ZERO_SHA) continue;
    const branch = shortRefName(change.ref);
    // A mirror's pull requests come from its source, heads and merges included.
    if (!repo.mirror_of) {
      tasks.push(updatePullHeads(env, exec, repo, branch, change.after, principal));
      tasks.push(markMergedByPush(env, exec, repo, branch, change.after, principal));
    }
    if (branch === defaultBranch && repo.kind === "repo") tasks.push(scheduleIndex(env, { ...repo, default_branch: defaultBranch }, change.after));
  }
  for (const result of await Promise.allSettled(tasks)) {
    if (result.status === "rejected") console.error("post-push task failed", result.reason);
  }
}

/** Open pull requests whose head is `branch` of `repo`: here, or in the repository a fork proposes to. */
async function updatePullHeads(env: Env, exec: ExecutionContext, repo: RepoRow, branch: string, sha: string, principal: AuthPrincipal | null) {
  const pulls = await env.DB.prepare(
    `SELECT * FROM pull_requests WHERE state = 'open' AND head_branch = ?1
       AND ((repo_id = ?2 AND head_repo_id IS NULL) OR head_repo_id = ?2) LIMIT 20`
  ).bind(branch, repo.id).all<PullRow & { repo_id: number }>();

  for (const pull of pulls.results) {
    if (pull.head_sha === sha) continue;
    const baseRepo = pull.repo_id === repo.id ? repo : await findRepoById(env, pull.repo_id);
    if (!baseRepo) continue;
    if (pull.head_repo_id) await syncForkHead(env, baseRepo, pull, repo, sha);
    const updated = await env.DB.prepare(
      "UPDATE pull_requests SET head_sha = ?1, updated_at = CURRENT_TIMESTAMP WHERE id = ?2 RETURNING *"
    ).bind(sha, pull.id).first<PullRow>();
    if (!updated) continue;
    if (updated.base_sha) await recordFiles(env, baseRepo, updated, updated.base_sha, sha).catch((error) => console.error("PR file index failed", error));
    emit(env, exec, baseRepo, "pull_request", "synchronize", { pull_request: await pullJson(env, baseRepo, updated), before: pull.head_sha, after: sha }, principal);
  }
}

/** A pull request whose head commit is now contained in its base branch was merged outside the forge. */
async function markMergedByPush(env: Env, exec: ExecutionContext, repo: RepoRow, baseBranch: string, baseSha: string, principal: AuthPrincipal | null) {
  const open = await env.DB.prepare(
    `SELECT * FROM pull_requests WHERE repo_id = ?1 AND base_branch = ?2 AND state = 'open' AND head_sha IS NOT NULL LIMIT 10`
  ).bind(repo.id, baseBranch).all<PullRow>();
  if (!open.results.length) return;

  using artifact = await env.ARTIFACTS.get(repo.artifact_name);
  for (const pull of open.results) {
    let ancestor: string | null;
    try {
      ancestor = await mergeBase(artifact, baseSha, pull.head_sha!, 500);
    } catch (error) {
      if (error instanceof HistoryLimitError) continue;
      throw error;
    }
    if (ancestor !== pull.head_sha) continue;
    const merged = await env.DB.prepare(
      `UPDATE pull_requests SET state = 'merged', merged_sha = ?1, merged_at = CURRENT_TIMESTAMP, merged_by = ?2,
         updated_at = CURRENT_TIMESTAMP WHERE id = ?3 AND state = 'open' RETURNING *`
    ).bind(baseSha, principal ? displayName(principal) : null, pull.id).first<PullRow>();
    if (!merged) continue;
    if (pull.workspace_id) {
      await env.DB.prepare("UPDATE workspaces SET status = 'merged', expires_at = datetime('now', '+1 day') WHERE id = ?1").bind(pull.workspace_id).run();
    }
    emit(env, exec, repo, "pull_request", "merged", { pull_request: await pullJson(env, repo, merged), via: "push" }, principal);
  }
}
