import { openRemote, shortRefName } from "./artifacts.ts";
import { triggerCi } from "./ci/runs.ts";
import { listRefs, type RefAdvertisement } from "./gitproto.ts";
import { HistoryLimitError, mergeBase } from "./history.ts";
import type { AuthPrincipal, Env, RepoRow } from "./types.ts";

const MAX_BRANCHES_PER_PUSH = 5;

/**
 * Runs after a client push finishes: compares refs before/after, then
 * triggers push CI, tracks PR head updates and detects PRs merged by push.
 */
export async function afterPush(
  env: Env,
  repo: RepoRow,
  before: RefAdvertisement,
  principal: AuthPrincipal | null
): Promise<void> {
  // A fresh token: the push may have outlived the one it used.
  const after = await listRefs(await openRemote(env, repo, "read"));
  const updated: Array<{ branch: string; sha: string }> = [];
  for (const [ref, sha] of after.refs) {
    if (ref.startsWith("refs/heads/") && before.refs.get(ref) !== sha) updated.push({ branch: shortRefName(ref), sha });
  }

  const statements = [env.DB.prepare("UPDATE repositories SET updated_at = CURRENT_TIMESTAMP WHERE id = ?1").bind(repo.id)];
  // The first push to a fresh repository decides the default branch if "main" was never pushed.
  if (!after.refs.has(`refs/heads/${repo.default_branch}`) && after.head && after.refs.has(after.head)) {
    statements.push(env.DB.prepare("UPDATE repositories SET default_branch = ?1 WHERE id = ?2").bind(shortRefName(after.head), repo.id));
  }
  await env.DB.batch(statements);
  if (!updated.length) return;

  const actorId = principal?.id ?? null;
  const tasks: Promise<unknown>[] = [];
  for (const { branch, sha } of updated.slice(0, MAX_BRANCHES_PER_PUSH)) {
    tasks.push(triggerCi(env, repo, { trigger: "push", sha, ref: branch, filterBranch: branch, actorId }));

    const heads = await env.DB.prepare(
      `UPDATE pull_requests SET head_sha = ?1, updated_at = CURRENT_TIMESTAMP
       WHERE repo_id = ?2 AND head_branch = ?3 AND state = 'open' RETURNING number, base_branch`
    ).bind(sha, repo.id, branch).all<{ number: number; base_branch: string }>();
    for (const pull of heads.results) {
      tasks.push(triggerCi(env, repo, {
        trigger: "pull_request",
        sha,
        ref: branch,
        filterBranch: pull.base_branch,
        pullRequestNumber: pull.number,
        actorId,
      }));
    }

    tasks.push(markMergedByPush(env, repo, branch, sha));
  }

  for (const result of await Promise.allSettled(tasks)) {
    if (result.status === "rejected") console.error("post-push task failed", result.reason);
  }
}

/** A PR whose head commit is now contained in its base branch was merged outside the forge. */
async function markMergedByPush(env: Env, repo: RepoRow, baseBranch: string, baseSha: string): Promise<void> {
  const open = await env.DB.prepare(
    `SELECT id, head_sha FROM pull_requests WHERE repo_id = ?1 AND base_branch = ?2 AND state = 'open' AND head_sha IS NOT NULL LIMIT 10`
  ).bind(repo.id, baseBranch).all<{ id: number; head_sha: string }>();
  if (!open.results.length) return;

  using artifact = await env.ARTIFACTS.get(repo.artifact_name);
  for (const pull of open.results) {
    let ancestor: string | null;
    try {
      ancestor = await mergeBase(artifact, baseSha, pull.head_sha, 500);
    } catch (error) {
      if (error instanceof HistoryLimitError) continue;
      throw error;
    }
    if (ancestor !== pull.head_sha) continue;
    await env.DB.prepare(
      `UPDATE pull_requests SET state = 'merged', merged_sha = ?1, merged_at = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP WHERE id = ?2 AND state = 'open'`
    ).bind(baseSha, pull.id).run();
  }
}
