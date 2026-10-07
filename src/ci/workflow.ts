import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { finishRun, type CiStatus } from "./runs.ts";
import type { CiConfig } from "./config.ts";
import type { Env } from "../types.ts";

export interface CiWorkflowParams {
  runId: string;
}

interface PlannedJob {
  id: string;
  name: string;
  timeoutMinutes: number;
}

/**
 * Durable orchestration for one CI run: mark it running, run every job in
 * parallel on its own runner Durable Object, then record the outcome.
 */
export class CiWorkflow extends WorkflowEntrypoint<Env, CiWorkflowParams> {
  async run(event: Readonly<WorkflowEvent<CiWorkflowParams>>, step: WorkflowStep): Promise<CiStatus> {
    const { runId } = event.payload;
    const env = this.env;

    const jobs = await step.do("start run", async (): Promise<PlannedJob[]> => {
      const started = await env.DB.prepare(
        `UPDATE ci_runs SET status = 'running', started_at = CURRENT_TIMESTAMP
         WHERE id = ?1 AND status = 'queued' RETURNING config`
      ).bind(runId).first<{ config: string | null }>();
      if (!started?.config) return [];
      const config = JSON.parse(started.config) as CiConfig;
      const rows = await env.DB.prepare("SELECT id, name FROM ci_jobs WHERE run_id = ?1 AND status = 'queued'")
        .bind(runId).all<{ id: string; name: string }>();
      return rows.results.map((row) => ({
        id: row.id,
        name: row.name,
        timeoutMinutes: config.jobs.find((job) => job.name === row.name)?.timeoutMinutes ?? 20,
      }));
    });

    await Promise.all(jobs.map((job) =>
      step.do(
        `job ${job.name}`,
        // Never retry: a job's commands are not idempotent. The extra minutes
        // cover container start, checkout and artifact upload.
        { retries: { limit: 0, delay: 0 }, timeout: (job.timeoutMinutes + 10) * 60_000 },
        async () => env.CI_RUNNER.getByName(job.id).runJob(job.id)
      ).catch(async (error) => {
        console.error("CI job step failed", runId, job.id, error);
        await env.DB.prepare(
          `UPDATE ci_jobs SET status = 'failed', finished_at = CURRENT_TIMESTAMP
           WHERE id = ?1 AND status IN ('queued', 'running')`
        ).bind(job.id).run();
        await env.CI_RUNNER.getByName(job.id).cancel().catch(() => undefined);
        return "failed" as const;
      })
    ));

    return step.do("finish run", async () => {
      await finishRun(env, runId);
      const row = await env.DB.prepare("SELECT status FROM ci_runs WHERE id = ?1").bind(runId).first<{ status: CiStatus }>();
      return row?.status ?? "failed";
    });
  }
}
