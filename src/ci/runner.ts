import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { decryptSecret } from "../crypto.ts";
import { cloneUrl, forgeOrigin } from "../repos.ts";
import { artifactKey, TERMINAL, type CiStatus } from "./runs.ts";
import type { CiConfig, CiJobSpec } from "./config.ts";
import type { CiRunner as RunnerKind, Env, RepoRow } from "../types.ts";

/**
 * Runner profiles. Both are Linux sandboxes on Cloudflare Containers driven
 * from this Durable Object; they differ in image and instance size.
 * - sandbox: small image (Node.js 24 + git), standard-1. The default.
 * - container: full toolchain image (build-essential, Python, etc.), standard-3.
 */
const PROFILES: Record<RunnerKind, { image: string; instance: "standard-1" | "standard-3" }> = {
  sandbox: { image: "sandbox", instance: "standard-1" },
  container: { image: "toolchain", instance: "standard-3" },
};

const CA_CERT = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const LOG_LIMIT = 8 * 1024 * 1024;
const ARTIFACT_LIMIT = 512 * 1024 * 1024;
const PART_SIZE = 8 * 1024 * 1024;

// Fetch exactly the commit under test. Falls back to fetching branches for
// servers that refuse to serve an arbitrary commit by id.
const CHECKOUT = `set -eu
git init -q /workspace
cd /workspace
git remote add origin "$REPO_URL"
if ! git -c protocol.version=2 fetch -q --no-tags --depth=1 origin "$SHA" 2>/dev/null; then
  git fetch -q --no-tags origin "+refs/heads/*:refs/remotes/origin/*"
fi
git -c advice.detachedHead=false checkout -q "$SHA"
git log -1 --format='HEAD is now at %h %s'
`;

interface JobRecord {
  id: string;
  run_id: string;
  name: string;
  status: CiStatus;
  log_key: string;
  repo_id: number;
  commit_sha: string;
  ref: string;
  trigger: string;
  runner: RunnerKind;
  config: string;
  pull_request_number: number | null;
  run_status: CiStatus;
}

/** Buffers job output, masks secrets, and periodically rewrites the log object in R2. */
class LogSink {
  private text = "";
  private pending = "";
  private dirty = false;
  private lastFlush = 0;
  private truncated = false;
  private chain: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setInterval>;
  private masks: string[];
  private readonly bucket: R2Bucket;
  private readonly key: string;

  constructor(bucket: R2Bucket, key: string, secrets: string[]) {
    this.bucket = bucket;
    this.key = key;
    // Mask whole values and each line of multi-line values; skip tiny values
    // that would shred ordinary output.
    this.masks = [...new Set(secrets.flatMap((value) => [value, ...value.split(/\r?\n/)]))]
      .filter((value) => value.length >= 4)
      .sort((a, b) => b.length - a.length);
    // Rewrite the log object every 2s while it is small, then every 10s so a
    // chatty job does not spend its CPU re-uploading megabytes.
    this.timer = setInterval(() => {
      if (this.pending) this.commit(this.pending.length);
      const interval = this.text.length > 1024 * 1024 ? 10_000 : 2000;
      if (this.dirty && Date.now() - this.lastFlush >= interval) void this.flush();
    }, 2000);
  }

  write(chunk: string): void {
    this.pending += chunk;
    const newline = this.pending.lastIndexOf("\n");
    // Only complete lines are masked and committed, so a secret split across
    // two chunks is still caught; very long partial lines are committed anyway.
    if (newline >= 0) this.commit(newline + 1);
    else if (this.pending.length > 64 * 1024) this.commit(this.pending.length);
  }

  line(text: string): void {
    this.write(text + "\n");
  }

  private commit(length: number): void {
    let piece = this.pending.slice(0, length);
    this.pending = this.pending.slice(length);
    for (const mask of this.masks) piece = piece.split(mask).join("***");
    if (this.truncated) return;
    if (this.text.length + piece.length > LOG_LIMIT) {
      this.text += piece.slice(0, Math.max(0, LOG_LIMIT - this.text.length));
      this.text += "\n[log truncated: output exceeded 8 MiB]\n";
      this.truncated = true;
    } else {
      this.text += piece;
    }
    this.dirty = true;
  }

  flush(): Promise<void> {
    this.dirty = false;
    this.lastFlush = Date.now();
    const snapshot = this.text;
    this.chain = this.chain.then(() =>
      this.bucket.put(this.key, snapshot, { httpMetadata: { contentType: "text/plain; charset=utf-8" } }).then(() => undefined)
    ).catch((error) => console.error("CI log flush failed", this.key, error));
    return this.chain;
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    if (this.pending) this.commit(this.pending.length);
    await this.flush();
  }
}

/** Upload a stream to R2 with multipart parts, without knowing its length up front. */
async function uploadStream(bucket: R2Bucket, key: string, stream: ReadableStream<Uint8Array>): Promise<number> {
  const upload = await bucket.createMultipartUpload(key, { httpMetadata: { contentType: "application/gzip" } });
  const parts: R2UploadedPart[] = [];
  let buffered: Uint8Array[] = [];
  let bufferedBytes = 0;
  let total = 0;
  const sendPart = async () => {
    const part = new Uint8Array(bufferedBytes);
    let offset = 0;
    for (const chunk of buffered) {
      part.set(chunk, offset);
      offset += chunk.length;
    }
    parts.push(await upload.uploadPart(parts.length + 1, part));
    buffered = [];
    bufferedBytes = 0;
  };
  try {
    const reader = stream.getReader();
    for (;;) {
      const { value: chunk, done } = await reader.read();
      if (done) break;
      total += chunk.length;
      if (total > ARTIFACT_LIMIT) throw new Error("artifact archive exceeds 512 MiB");
      buffered.push(chunk);
      bufferedBytes += chunk.length;
      if (bufferedBytes >= PART_SIZE) await sendPart();
    }
    if (bufferedBytes || !parts.length) await sendPart();
    await upload.complete(parts);
    return total;
  } catch (error) {
    await upload.abort().catch(() => undefined);
    throw error;
  }
}

/** One Durable Object per CI job; it owns that job's Linux sandbox. */
export class CiRunner extends DurableObject<Env> {
  private active: Promise<CiStatus> | null = null;
  private activeJob: string | null = null;
  private abort: AbortController | null = null;

  async runJob(jobId: string): Promise<CiStatus> {
    // A Workflow step that is replayed while the job still runs joins it.
    if (this.active && this.activeJob === jobId) return this.active;
    this.activeJob = jobId;
    this.active = this.execute(jobId).finally(() => {
      this.active = null;
    });
    return this.active;
  }

  async cancel(): Promise<void> {
    this.abort?.abort(new Error("cancelled"));
    const container = this.ctx.container;
    if (container?.running) await container.destroy("cancelled").catch(() => undefined);
  }

  private async execute(jobId: string): Promise<CiStatus> {
    const env = this.env;
    const job = await env.DB.prepare(
      `SELECT j.id, j.run_id, j.name, j.status, j.log_key, r.repo_id, r.commit_sha, r.ref, r.trigger,
              r.runner, r.config, r.pull_request_number, r.status AS run_status
       FROM ci_jobs j JOIN ci_runs r ON r.id = j.run_id WHERE j.id = ?1`
    ).bind(jobId).first<JobRecord>();
    if (!job) return "failed";
    if (TERMINAL.includes(job.status)) return job.status;
    if (job.run_status === "cancelled") return this.finish(job, "cancelled", null);

    const repo = await env.DB.prepare("SELECT * FROM repositories WHERE id = ?1").bind(job.repo_id).first<RepoRow>();
    const spec = (JSON.parse(job.config) as CiConfig).jobs.find((candidate) => candidate.name === job.name);
    if (!repo || !spec) return this.finish(job, "failed", null);

    const started = await env.DB.prepare(
      `UPDATE ci_jobs SET status = 'running', started_at = CURRENT_TIMESTAMP WHERE id = ?1 AND status = 'queued' RETURNING id`
    ).bind(jobId).first();
    if (!started) return "failed";

    const secrets = await this.loadSecrets(repo, spec);
    const log = new LogSink(env.CI_STORAGE, job.log_key, Object.values(secrets));
    const config = JSON.parse(job.config) as CiConfig;
    const deadline = Date.now() + spec.timeoutMinutes * 60_000;
    this.abort = new AbortController();
    let status: CiStatus = "failed";
    let exitCode: number | null = null;
    let artifact: { key: string; size: number } | null = null;

    try {
      log.line(`inds CI · job ${spec.name} · ${job.runner} runner · ${repo.owner_slug}/${repo.name}@${job.commit_sha.slice(0, 12)}`);
      for (const name of spec.secrets) if (!(name in secrets)) log.line(`warning: secret ${name} is not set for this repository`);

      const container = await this.startContainer(repo, job.runner);
      const run = (argv: string[], vars: Record<string, string>, cwd: string) => this.exec(container, argv, vars, cwd, log);

      log.line("\n▶ checkout");
      exitCode = await run(["bash", "-c", CHECKOUT], {
        HOME: "/root",
        REPO_URL: cloneUrl(env, repo),
        SHA: job.commit_sha,
        GIT_SSL_CAINFO: CA_CERT,
        GIT_TERMINAL_PROMPT: "0",
      }, "/");

      if (exitCode === 0) {
        const vars: Record<string, string> = {
          HOME: "/root",
          LANG: "C.UTF-8",
          TERM: "dumb",
          CI: "true",
          INDS_CI: "true",
          INDS_REPOSITORY: `${repo.owner_slug}/${repo.name}`,
          INDS_SHA: job.commit_sha,
          INDS_REF: job.ref,
          INDS_EVENT: job.trigger,
          INDS_RUN_ID: job.run_id,
          INDS_JOB: spec.name,
          INDS_SERVER_URL: forgeOrigin(env),
          ...(job.pull_request_number ? { INDS_PULL_REQUEST: String(job.pull_request_number) } : {}),
          ...config.env,
          ...spec.env,
          ...secrets,
        };
        for (const command of spec.run) {
          const remaining = Math.floor((deadline - Date.now()) / 1000);
          if (remaining <= 0) {
            exitCode = 124;
            break;
          }
          log.line(`\n▶ ${command.split("\n")[0]}${command.includes("\n") ? " …" : ""}`);
          exitCode = await run(
            ["timeout", "--kill-after=10", String(remaining), "bash", "-eo", "pipefail", "-c", command],
            vars,
            "/workspace"
          );
          if (exitCode !== 0) break;
        }
        if (exitCode === 124) log.line(`\n✖ job exceeded its ${spec.timeoutMinutes} minute timeout`);
        if (spec.artifacts.length && !this.abort.signal.aborted) {
          artifact = await this.uploadArtifacts(container, job, spec, log);
        }
      }
      status = this.abort.signal.aborted ? "cancelled" : exitCode === 0 ? "passed" : "failed";
      log.line(status === "passed" ? "\n✔ job passed" : status === "cancelled" ? "\n■ job cancelled" : `\n✖ job failed (exit code ${exitCode})`);
    } catch (error) {
      status = this.abort.signal.aborted ? "cancelled" : "failed";
      log.line(status === "cancelled" ? "\n■ job cancelled" : `\n✖ runner error: ${error instanceof Error ? error.message : String(error)}`);
      console.error("CI job error", jobId, error);
    } finally {
      await log.close();
      const container = this.ctx.container;
      if (container?.running) await container.destroy().catch(() => undefined);
      this.abort = null;
    }
    return this.finish(job, status, exitCode, artifact);
  }

  private async finish(
    job: JobRecord,
    status: CiStatus,
    exitCode: number | null,
    artifact: { key: string; size: number } | null = null
  ): Promise<CiStatus> {
    await this.env.DB.prepare(
      `UPDATE ci_jobs SET status = ?2, exit_code = ?3, artifact_key = ?4, artifact_size = ?5,
         finished_at = CURRENT_TIMESTAMP
       WHERE id = ?1 AND status IN ('queued', 'running')`
    ).bind(job.id, status, exitCode, artifact?.key ?? null, artifact?.size ?? null).run();
    return status;
  }

  private async loadSecrets(repo: RepoRow, spec: CiJobSpec): Promise<Record<string, string>> {
    if (!spec.secrets.length) return {};
    const rows = await this.env.DB.prepare(
      `SELECT name, ciphertext, nonce FROM ci_secrets WHERE repo_id = ?1 AND name IN (${spec.secrets.map((_, i) => `?${i + 2}`).join(", ")})`
    ).bind(repo.id, ...spec.secrets).all<{ name: string; ciphertext: string; nonce: string }>();
    const out: Record<string, string> = {};
    for (const row of rows.results) out[row.name] = await decryptSecret(this.env, row.ciphertext, row.nonce);
    return out;
  }

  private async startContainer(repo: RepoRow, kind: RunnerKind): Promise<Container> {
    const container = this.ctx.container;
    if (!container) throw new Error("CI runner container binding is not configured");
    if (container.running) await container.destroy("stale sandbox");

    // Git traffic to the forge is answered by CiGitGateway inside this Worker,
    // which holds the Artifacts credential. The sandbox never sees a token and
    // can only fetch this one repository.
    const gateway = this.ctx.exports.CiGitGateway({
      props: { artifactName: repo.artifact_name, path: new URL(cloneUrl(this.env, repo)).pathname },
    });
    await container.interceptOutboundHttps(new URL(forgeOrigin(this.env)).host, gateway);

    const profile = PROFILES[kind] ?? PROFILES.sandbox;
    const image = container.images[profile.image];
    if (!image) throw new Error(`runner image '${profile.image}' is not configured`);
    container.start({
      image,
      instance: profile.instance,
      enableInternet: true,
      entrypoint: ["sleep", "infinity"],
      labels: { purpose: "inds-ci" },
    });
    return container;
  }

  /** Run a command, streaming combined stdout/stderr into the log. Returns its exit code. */
  private async exec(container: Container, argv: string[], vars: Record<string, string>, cwd: string, log: LogSink): Promise<number> {
    const process = await container.exec(argv, { cwd, env: vars, stdout: "pipe", stderr: "combined", signal: this.abort!.signal });
    const reader = process.stdout!.pipeThrough(new TextDecoderStream()).getReader();
    const pump = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        log.write(value);
      }
    })().catch(() => undefined);
    const code = await process.exitCode;
    // Background processes can hold stdout open after the command exits.
    await Promise.race([pump, new Promise((resolve) => setTimeout(resolve, 2000))]);
    await reader.cancel().catch(() => undefined);
    return code;
  }

  private async uploadArtifacts(container: Container, job: JobRecord, spec: CiJobSpec, log: LogSink) {
    log.line(`\n▶ upload artifacts: ${spec.artifacts.join(", ")}`);
    const process = await container.exec(
      ["tar", "-czf", "-", "--ignore-failed-read", "-C", "/workspace", "--", ...spec.artifacts],
      { cwd: "/workspace", env: { HOME: "/root" }, stdout: "pipe", stderr: "pipe", signal: this.abort!.signal }
    );
    const errors = new Response(process.stderr).text();
    const key = artifactKey(job.run_id, job.id);
    try {
      const size = await uploadStream(this.env.CI_STORAGE, key, process.stdout!);
      const code = await process.exitCode;
      const stderr = (await errors).trim();
      if (stderr) log.line(stderr);
      if (code !== 0) {
        log.line(`warning: tar exited with ${code}; the archive may be incomplete`);
      }
      log.line(`uploaded ${(size / 1024).toFixed(1)} KiB`);
      return { key, size };
    } catch (error) {
      log.line(`warning: artifact upload failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }
}

export interface GitGatewayProps {
  artifactName: string;
  /** Clone path, e.g. /owner/repo.git */
  path: string;
}

/**
 * Answers Git requests from CI sandboxes. Only fetches (upload-pack) of the
 * job's own repository are allowed; the Artifacts token is added here and
 * never enters the sandbox.
 */
export class CiGitGateway extends WorkerEntrypoint<Env, GitGatewayProps> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { artifactName, path } = this.ctx.props;
    const discovery = request.method === "GET" && url.pathname === `${path}/info/refs` && url.searchParams.get("service") === "git-upload-pack";
    const fetchPack = request.method === "POST" && url.pathname === `${path}/git-upload-pack`;
    if (!discovery && !fetchPack) return new Response("Forbidden", { status: 403 });

    using artifact = await this.env.ARTIFACTS.get(artifactName);
    const [info, token] = await Promise.all([artifact.info(), artifact.createToken("read", 300)]);
    const upstream = new URL(info.remote);
    upstream.pathname = upstream.pathname.replace(/\/$/, "") + url.pathname.slice(path.length);
    upstream.search = url.search;

    const headers = new Headers();
    for (const name of ["content-type", "accept", "content-encoding", "git-protocol", "user-agent"]) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    headers.set("authorization", `Bearer ${token.plaintext}`);
    return fetch(upstream, { method: request.method, headers, body: fetchPack ? request.body : undefined });
  }
}
