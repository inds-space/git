import { CI_CONFIG_PATHS, parseCiConfig, shouldRun, type CiConfig, type CiTrigger } from "./config.ts";
import type { CiRunner, Env, RepoRow } from "../types.ts";

export type CiStatus = "queued" | "running" | "passed" | "failed" | "cancelled";
export const TERMINAL: CiStatus[] = ["passed", "failed", "cancelled"];

export interface CiRunRow {
  id: string;
  repo_id: number;
  commit_sha: string;
  ref: string;
  trigger: CiTrigger;
  runner: CiRunner;
  status: CiStatus;
  pull_request_number: number | null;
  actor_id: string | null;
  config: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface CiJobRow {
  id: string;
  run_id: string;
  name: string;
  status: CiStatus;
  exit_code: number | null;
  log_key: string | null;
  artifact_key: string | null;
  artifact_size: number | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface TriggerOptions {
  trigger: CiTrigger;
  sha: string;
  /** Branch the commit was pushed to, or the PR head branch. */
  ref: string;
  /** Branch used for `on.*.branches` filters: the pushed branch, or the PR base branch. */
  filterBranch: string;
  pullRequestNumber?: number | null;
  actorId?: string | null;
  /** Ignore `on` filters and duplicate suppression (manual runs and re-runs). */
  force?: boolean;
}

export function logKey(runId: string, jobId: string): string {
  return `runs/${runId}/jobs/${jobId}/log.txt`;
}

export function artifactKey(runId: string, jobId: string): string {
  return `runs/${runId}/jobs/${jobId}/artifacts.tar.gz`;
}

async function readConfig(env: Env, repo: RepoRow, sha: string): Promise<string | null> {
  using artifact = await env.ARTIFACTS.get(repo.artifact_name);
  for (const path of CI_CONFIG_PATHS) {
    const file = await artifact.readFile({ ref: sha, path }).catch(() => null);
    if (file) return file.text();
  }
  return null;
}

/**
 * Start a CI run for a commit if the repository has `.inds/ci.yml` and the
 * config subscribes to this event. A config that fails to parse produces a
 * failed run carrying the error, so the author sees why nothing ran.
 */
export async function triggerCi(env: Env, repo: RepoRow, options: TriggerOptions): Promise<CiRunRow | null> {
  const source = await readConfig(env, repo, options.sha);
  if (source === null) return null;

  const parsed = parseCiConfig(source);
  let config: CiConfig | null = null;
  let error: string | null = null;
  if (parsed.ok) {
    if (!options.force && !shouldRun(parsed.config, options.trigger, options.filterBranch)) return null;
    config = parsed.config;
  } else {
    error = `.inds/ci.yml: ${parsed.error}`;
  }

  if (!options.force) {
    const duplicate = await env.DB.prepare(
      `SELECT id FROM ci_runs WHERE repo_id = ?1 AND commit_sha = ?2 AND trigger = ?3
       AND COALESCE(pull_request_number, 0) = ?4 AND status IN ('queued', 'running') LIMIT 1`
    ).bind(repo.id, options.sha, options.trigger, options.pullRequestNumber ?? 0).first();
    if (duplicate) return null;
  }

  const runId = crypto.randomUUID();
  const runner: CiRunner = config?.runner ?? repo.ci_runner;
  const statements = [
    env.DB.prepare(
      `INSERT INTO ci_runs (id, repo_id, commit_sha, ref, trigger, runner, status, pull_request_number, actor_id, config, error, finished_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, CASE WHEN ?7 = 'failed' THEN CURRENT_TIMESTAMP END)`
    ).bind(
      runId, repo.id, options.sha, options.ref, options.trigger, runner,
      error ? "failed" : "queued",
      options.pullRequestNumber ?? null, options.actorId ?? null,
      config ? JSON.stringify(config) : null, error,
    ),
  ];
  for (const job of config?.jobs ?? []) {
    const jobId = crypto.randomUUID();
    statements.push(env.DB.prepare(
      "INSERT INTO ci_jobs (id, run_id, name, log_key) VALUES (?1, ?2, ?3, ?4)"
    ).bind(jobId, runId, job.name, logKey(runId, jobId)));
  }
  await env.DB.batch(statements);

  if (!error) {
    try {
      await env.CI_WORKFLOW.create({ id: runId, params: { runId } });
    } catch (cause) {
      console.error("CI workflow create failed", runId, cause);
      await finishRun(env, runId, "failed", "The CI scheduler is unavailable. Re-run to try again.");
    }
  }
  return env.DB.prepare("SELECT * FROM ci_runs WHERE id = ?1").bind(runId).first<CiRunRow>();
}

/** Close a run: explicit status, or derived from its jobs. */
export async function finishRun(env: Env, runId: string, status?: CiStatus, error?: string): Promise<void> {
  if (!status) {
    const jobs = await env.DB.prepare("SELECT status FROM ci_jobs WHERE run_id = ?1").bind(runId).all<{ status: CiStatus }>();
    const states = jobs.results.map((job) => job.status);
    status = states.includes("cancelled")
      ? "cancelled"
      : states.length && states.every((state) => state === "passed") ? "passed" : "failed";
  }
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE ci_jobs SET status = ?2, finished_at = COALESCE(finished_at, CURRENT_TIMESTAMP)
       WHERE run_id = ?1 AND status IN ('queued', 'running')`
    ).bind(runId, status === "passed" ? "failed" : status),
    env.DB.prepare(
      `UPDATE ci_runs SET status = ?2, error = COALESCE(?3, error), finished_at = CURRENT_TIMESTAMP
       WHERE id = ?1 AND status IN ('queued', 'running')`
    ).bind(runId, status, error ?? null),
  ]);
}
