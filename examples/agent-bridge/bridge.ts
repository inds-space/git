// Agent bridge: receives `agent.task` webhooks from git.inds.space and runs a
// coding agent on each task, several at once. No dependencies (Node 22+).
//
//   AGENT_SECRET=...  AGENT_COMMAND='claude -p "$(cat "$TASK_FILE")" --permission-mode acceptEdits' \
//   node examples/agent-bridge/bridge.ts
//
// For every task it clones the workspace (or pull request branch) with the
// task's own short-lived credential, runs AGENT_COMMAND in the checkout, then
// pushes new commits and opens the pull request if the agent did not.

import { execFile, spawn } from "node:child_process";
import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const SECRET = process.env.AGENT_SECRET ?? "";
const COMMAND = process.env.AGENT_COMMAND ?? "";
const PORT = Number(process.env.PORT ?? 8788);
const MAX_JOBS = Number(process.env.MAX_JOBS ?? 4);
const KEEP = process.env.KEEP_WORKDIRS === "1";
if (!SECRET || !COMMAND) {
  console.error("Set AGENT_SECRET (the agent's webhook secret) and AGENT_COMMAND.");
  process.exit(1);
}

interface Task {
  delivery: string;
  action: "assigned" | "mentioned" | "review_requested" | "changes_requested" | "pull_request_opened";
  agent: string;
  repository: { full_name: string };
  api: { base: string };
  credentials: { token: string };
  task: {
    kind: "issue" | "pull_request";
    instructions: string;
    issue?: { number: number; title: string };
    workspace?: { id: string; branch: string; clone_url: string; base_branch: string };
    pull_request?: { number: number; title: string; head: string; head_clone_url: string };
  };
}

function verify(body: Buffer, header: string | undefined): boolean {
  const expected = Buffer.from(`sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`);
  const actual = Buffer.from(header ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function git(cwd: string, token: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-c", `http.extraHeader=Authorization: Bearer ${token}`, ...args], {
    cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.trim();
}

async function api(task: Task, method: string, path: string, body?: unknown) {
  const response = await fetch(`${task.api.base}/repos/${task.repository.full_name}${path}`, {
    method,
    headers: { authorization: `Bearer ${task.credentials.token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: await response.json().catch(() => null) as any };
}

async function work(task: Task): Promise<void> {
  const label = `${task.repository.full_name} ${task.action} ${task.task.issue ? `#${task.task.issue.number}` : `PR #${task.task.pull_request?.number}`}`;
  const token = task.credentials.token;
  const dir = await mkdtemp(join(tmpdir(), `agent-${task.agent}-`));
  try {
    const source = task.task.workspace
      ? { url: task.task.workspace.clone_url, branch: task.task.workspace.branch }
      : { url: task.task.pull_request!.head_clone_url, branch: task.task.pull_request!.head };
    await git(tmpdir(), token, "clone", "-q", "--branch", source.branch, source.url, dir);
    await git(dir, token, "config", "user.name", task.agent);
    await git(dir, token, "config", "user.email", `${task.agent}@agents.noreply.inds.space`);
    const before = await git(dir, token, "rev-parse", "HEAD");

    const taskFile = join(dir, ".git", "AGENT_TASK.md");
    await writeFile(taskFile, task.task.instructions);
    console.log(`[${label}] running agent in ${dir}`);
    const code = await new Promise<number>((resolve) => {
      const child = spawn("sh", ["-c", COMMAND], {
        cwd: dir,
        stdio: ["ignore", "inherit", "inherit"],
        env: {
          ...process.env,
          TASK_FILE: taskFile,
          TASK_JSON: JSON.stringify(task.task),
          INDS_TOKEN: token,
          INDS_API: task.api.base,
          INDS_REPO: task.repository.full_name,
        },
      });
      child.on("close", (status) => resolve(status ?? 1));
    });
    console.log(`[${label}] agent exited with ${code}`);

    // Commit anything left uncommitted, push, and propose.
    if ((await git(dir, token, "status", "--porcelain")).length) {
      await git(dir, token, "add", "-A");
      await git(dir, token, "commit", "-q", "-m", task.task.issue ? `Work on #${task.task.issue.number}: ${task.task.issue.title}` : "Address review feedback");
    }
    const after = await git(dir, token, "rev-parse", "HEAD");
    if (after === before) return;
    const remoteTip = (await git(dir, token, "ls-remote", "origin", `refs/heads/${source.branch}`)).split(/\s/)[0];
    if (remoteTip !== after) await git(dir, token, "push", "-q", "origin", `HEAD:${source.branch}`);

    if (task.task.workspace && task.task.issue) {
      const pulls = await api(task, "GET", "/pulls?state=open");
      const existing = pulls.json?.items?.find((pull: any) => pull.workspace_id === task.task.workspace!.id);
      if (!existing) {
        const created = await api(task, "POST", "/pulls", {
          title: task.task.issue.title,
          body: `Fixes #${task.task.issue.number}`,
          base: task.task.workspace.base_branch,
          workspace: task.task.workspace.id,
          context: `Opened by ${task.agent} via the agent bridge.`,
        });
        console.log(`[${label}] pull request: ${created.status} #${created.json?.item?.number ?? "?"}`);
      }
    }
  } catch (error) {
    console.error(`[${label}] failed:`, error);
  } finally {
    if (!KEEP) await rm(dir, { recursive: true, force: true });
  }
}

// A small queue: up to MAX_JOBS agents work concurrently.
const queue: Task[] = [];
const seen = new Set<string>();
let active = 0;
function pump(): void {
  while (active < MAX_JOBS && queue.length) {
    const task = queue.shift()!;
    active++;
    work(task).finally(() => {
      active--;
      pump();
    });
  }
}

createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    if (req.method !== "POST" || !verify(body, req.headers["x-inds-signature-256"] as string | undefined)) {
      res.writeHead(401).end();
      return;
    }
    const payload = JSON.parse(body.toString("utf8"));
    if (req.headers["x-inds-event"] !== "agent.task") {
      res.writeHead(204).end();
      return;
    }
    // Retries reuse the delivery id; run each task once.
    if (!seen.has(payload.delivery)) {
      seen.add(payload.delivery);
      queue.push(payload as Task);
      pump();
    }
    res.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify({ queued: true, active, waiting: queue.length }));
  });
}).listen(PORT, () => console.log(`agent bridge on :${PORT}, up to ${MAX_JOBS} concurrent tasks`));
