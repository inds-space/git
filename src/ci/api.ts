import { requirePermission } from "../auth.ts";
import { resolveCommit, shortRefName } from "../artifacts.ts";
import { fail, json, pageParams, readJson } from "../http.ts";
import { finishRun, TERMINAL, triggerCi, type CiJobRow, type CiRunRow } from "./runs.ts";
import type { RepoContext } from "../types.ts";

function runJson(run: CiRunRow) {
  const { config: _config, ...rest } = run;
  return rest;
}

async function findRun(ctx: RepoContext, runId: string): Promise<CiRunRow> {
  const run = await ctx.env.DB.prepare("SELECT * FROM ci_runs WHERE id = ?1 AND repo_id = ?2")
    .bind(runId, ctx.repo.id).first<CiRunRow>();
  if (!run) throw fail(404, "Unknown CI run");
  return run;
}

async function findJob(ctx: RepoContext, runId: string, jobId: string): Promise<CiJobRow> {
  const run = await findRun(ctx, runId);
  const job = await ctx.env.DB.prepare("SELECT * FROM ci_jobs WHERE id = ?1 AND run_id = ?2")
    .bind(jobId, run.id).first<CiJobRow>();
  if (!job) throw fail(404, "Unknown CI job");
  return job;
}

export async function listRuns(ctx: RepoContext): Promise<Response> {
  const { page, perPage, offset } = pageParams(ctx.url, 25, 100);
  const where = ["repo_id = ?1"];
  const params: Array<string | number> = [ctx.repo.id];
  const sha = ctx.url.searchParams.get("sha");
  const pull = ctx.url.searchParams.get("pull");
  const ref = ctx.url.searchParams.get("ref");
  if (sha) {
    params.push(sha);
    where.push(`commit_sha = ?${params.length}`);
  }
  if (pull) {
    params.push(Number(pull));
    where.push(`pull_request_number = ?${params.length}`);
  }
  if (ref) {
    params.push(ref);
    where.push(`ref = ?${params.length}`);
  }
  params.push(perPage + 1, offset);
  const rows = await ctx.env.DB.prepare(
    `SELECT * FROM ci_runs WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id
     LIMIT ?${params.length - 1} OFFSET ?${params.length}`
  ).bind(...params).all<CiRunRow>();
  return json({ runs: rows.results.slice(0, perPage).map(runJson), page, hasMore: rows.results.length > perPage });
}

export async function getRun(ctx: RepoContext, runId: string): Promise<Response> {
  const run = await findRun(ctx, runId);
  const jobs = await ctx.env.DB.prepare("SELECT * FROM ci_jobs WHERE run_id = ?1 ORDER BY created_at, name")
    .bind(run.id).all<CiJobRow>();
  return json({ run: runJson(run), jobs: jobs.results });
}

/** Job log as plain text. The log object is rewritten while the job runs, so clients poll until x-ci-complete. */
export async function getJobLog(ctx: RepoContext, runId: string, jobId: string): Promise<Response> {
  const job = await findJob(ctx, runId, jobId);
  const object = job.log_key ? await ctx.env.CI_STORAGE.get(job.log_key) : null;
  return new Response(object ? object.body : "", {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "x-ci-status": job.status,
      "x-ci-complete": String(TERMINAL.includes(job.status)),
    },
  });
}

export async function getJobArtifact(ctx: RepoContext, runId: string, jobId: string): Promise<Response> {
  const job = await findJob(ctx, runId, jobId);
  const object = job.artifact_key ? await ctx.env.CI_STORAGE.get(job.artifact_key) : null;
  if (!object) throw fail(404, "This job has no artifacts");
  const filename = `${ctx.repo.name}-${job.name}-${runId.slice(0, 8)}.tar.gz`;
  return new Response(object.body, {
    headers: {
      "content-type": "application/gzip",
      "content-length": String(object.size),
      "content-disposition": `attachment; filename="${filename.replace(/[^A-Za-z0-9._-]/g, "_")}"`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, max-age=3600",
    },
  });
}

/** Manually run CI for a branch, tag or commit, ignoring the config's `on` filters. */
export async function createRun(ctx: RepoContext): Promise<Response> {
  const principal = requirePermission(ctx, "write");
  const body = await readJson<{ ref: string }>(ctx.request);
  const ref = typeof body.ref === "string" && body.ref ? body.ref : ctx.repo.default_branch;
  using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);
  const commit = await resolveCommit(artifact, ref);
  const run = await triggerCi(ctx.env, ctx.repo, {
    trigger: "manual",
    sha: commit.hash,
    ref: shortRefName(ref),
    filterBranch: shortRefName(ref),
    actorId: principal.id,
    force: true,
  });
  if (!run) throw fail(422, "No .inds/ci.yml found at that ref");
  return json({ run: runJson(run) }, { status: 201 });
}

export async function rerun(ctx: RepoContext, runId: string): Promise<Response> {
  const principal = requirePermission(ctx, "write");
  const previous = await findRun(ctx, runId);
  if (!TERMINAL.includes(previous.status)) throw fail(409, "The run is still in progress");
  const run = await triggerCi(ctx.env, ctx.repo, {
    trigger: previous.trigger,
    sha: previous.commit_sha,
    ref: previous.ref,
    filterBranch: previous.ref,
    pullRequestNumber: previous.pull_request_number,
    actorId: principal.id,
    force: true,
  });
  if (!run) throw fail(422, "No .inds/ci.yml found at that commit");
  return json({ run: runJson(run) }, { status: 201 });
}

export async function cancelRun(ctx: RepoContext, runId: string): Promise<Response> {
  requirePermission(ctx, "write");
  const run = await findRun(ctx, runId);
  if (TERMINAL.includes(run.status)) return json({ run: runJson(run) });

  await finishRun(ctx.env, run.id, "cancelled");
  const jobs = await ctx.env.DB.prepare("SELECT id FROM ci_jobs WHERE run_id = ?1").bind(run.id).all<{ id: string }>();
  ctx.exec.waitUntil((async () => {
    await Promise.allSettled(jobs.results.map((job) => ctx.env.CI_RUNNER.getByName(job.id).cancel()));
    const instance = await ctx.env.CI_WORKFLOW.get(run.id).catch(() => null);
    await instance?.terminate().catch(() => undefined);
  })());
  return json({ run: runJson((await findRun(ctx, run.id))) });
}

/** Latest run per trigger for a commit: the status badge for commits and pull requests. */
export async function commitStatus(ctx: RepoContext, sha: string): Promise<Response> {
  const rows = await ctx.env.DB.prepare(
    `SELECT * FROM ci_runs WHERE repo_id = ?1 AND commit_sha = ?2 ORDER BY created_at DESC LIMIT 20`
  ).bind(ctx.repo.id, sha).all<CiRunRow>();
  const latest = new Map<string, CiRunRow>();
  for (const run of rows.results) if (!latest.has(run.trigger)) latest.set(run.trigger, run);
  const runs = [...latest.values()];
  const states = runs.map((run) => run.status);
  const state = !runs.length
    ? null
    : states.some((s) => s === "failed") ? "failed"
    : states.some((s) => s === "queued" || s === "running") ? "pending"
    : states.every((s) => s === "passed") ? "passed" : "cancelled";
  return json({ sha, state, runs: runs.map(runJson) });
}
