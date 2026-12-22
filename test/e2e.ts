// End-to-end: the Worker in the local Workers runtime (wrangler dev --env dev),
// real `git` clients, and the Artifacts emulator. Covers the platform flows
// people and agents depend on. Run with: npm run test:e2e

import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import { execFile } from "node:child_process";

const ROOT = new URL("..", import.meta.url).pathname;
const PORT = 8787;
// Live mode: E2E_BASE (deployed test Worker), E2E_GATE (its TEST_GATE) and
// E2E_SINK (a webhook sink Worker) instead of a local runtime.
const LIVE = !!process.env.E2E_BASE;
const BASE = process.env.E2E_BASE ?? `http://localhost:${PORT}`;
const GATE = process.env.E2E_GATE ?? "";
const SINK = process.env.E2E_SINK ?? "";
const R = LIVE ? `demo${Date.now().toString(36)}` : "demo";

/** fetch with the test gate for requests to the forge. */
function gfetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers as HeadersInit | undefined);
  if (GATE && input.startsWith(BASE)) headers.set("x-test-gate", GATE);
  return fetch(input, { ...init, headers });
}
const ALICE = "alice-token";
const BOB = "bob-token";
const CAROL = "carol-token";

let worker: ChildProcess;
let emulator: ChildProcess;
let state: string;
let work: string;

async function api(token: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await gfetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined && !(body instanceof Uint8Array) ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: (body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body)) as BodyInit | undefined,
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: response.status, json, headers: response.headers, text };
}

async function ok(token: string | null, method: string, path: string, body?: unknown) {
  const result = await api(token, method, path, body);
  assert.ok(result.status < 400, `${method} ${path} -> ${result.status} ${result.text.slice(0, 500)}`);
  return result.json;
}

function cloneUrl(token: string, path: string): string {
  const url = new URL(`${BASE}/${path}.git`);
  url.username = GATE || "x";
  url.password = token;
  return url.toString();
}

const run = promisify(execFile);
const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };

// Git runs asynchronously: the webhook receiver lives in this process.
async function sh(cwd: string, ...args: string[]): Promise<string> {
  return (await run("git", args, { cwd, env: GIT_ENV, maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
}

async function gitFails(cwd: string, ...args: string[]): Promise<string> {
  try {
    await sh(cwd, ...args);
  } catch (error) {
    return String((error as { stderr?: string }).stderr ?? error);
  }
  assert.fail(`git ${args.join(" ")} should have failed`);
}

async function eventually<T>(fn: () => Promise<T | null | undefined | false>, what: string, timeoutMs = 20000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

// Webhook receiver.
type Delivery = { event: string; signature: string; body: string; payload: any };
const deliveries: Delivery[] = [];
let sinkCursor = 0;

async function allDeliveries(): Promise<Delivery[]> {
  if (!LIVE) return deliveries;
  const rows = await (await fetch(`${SINK}/deliveries?since=${sinkCursor}`, { headers: { "x-test-gate": GATE } })).json() as Array<{ id: number; event: string; signature: string; body: string }>;
  for (const row of rows) {
    sinkCursor = Math.max(sinkCursor, row.id);
    deliveries.push({ event: row.event, signature: row.signature, body: row.body, payload: JSON.parse(row.body) });
  }
  return deliveries;
}
let receiver: Server;
let receiverUrl: string;

before(async () => {
  state = mkdtempSync(join(tmpdir(), "forge-e2e-"));
  work = mkdtempSync(join(tmpdir(), "forge-e2e-work-"));
  if (LIVE) {
    receiverUrl = `${SINK}/hook`;
    await allDeliveries();
    deliveries.length = 0;
    return;
  }
  emulator = spawn(process.execPath, [join(ROOT, "test/emulator/artifacts-server.ts"), "8790", join(state, "artifacts")], { stdio: ["ignore", "inherit", "inherit"] });

  receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      deliveries.push({ event: String(req.headers["x-inds-event"]), signature: String(req.headers["x-inds-signature-256"]), body, payload: JSON.parse(body) });
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  const address = receiver.address();
  receiverUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/hook`;

  const wrangler = join(ROOT, "node_modules/.bin/wrangler");
  execFileSync(wrangler, ["d1", "migrations", "apply", "DB", "--env", "dev", "--local", "--persist-to", join(state, "wrangler")], { cwd: ROOT, stdio: "pipe" });
  worker = spawn(wrangler, ["dev", "--env", "dev", "--port", String(PORT), "--persist-to", join(state, "wrangler"), "--show-interactive-dev-session=false"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  worker.stdout!.on("data", (chunk) => (log += chunk));
  worker.stderr!.on("data", (chunk) => (log += chunk));
  process.on("exit", () => {
    worker.kill();
    emulator.kill();
  });
  await eventually(async () => (await gfetch(`${BASE}/health`).catch(() => null))?.ok, "wrangler dev", 60000).catch((error) => {
    console.error(log);
    throw error;
  });
  (globalThis as any).workerLog = () => log;
});

after(() => {
  if (!LIVE) writeFileSync(join(ROOT, ".wrangler/e2e-worker.log"), (globalThis as any).workerLog?.() ?? "");
  worker?.kill();
  emulator?.kill();
  receiver?.close();
  if (process.env.KEEP_E2E) console.log("state kept in", state, work);
  else {
    rmSync(state, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

describe("forge end to end", () => {
  let mainSha = "";

  test("create a repository with a README and browse it", async () => {
    const created = await api(ALICE, "POST", "/api/repos", { name: R, description: "Demo repo", readme: true, visibility: "public" });
    assert.equal(created.status, 201, created.text);
    const repo = await ok(ALICE, "GET", `/api/repos/alice/${R}`);
    assert.equal(repo.repository.default_branch, "main");
    assert.equal(repo.permission, "admin");
    const tree = await ok(ALICE, "GET", `/api/repos/alice/${R}/tree`);
    assert.deepEqual(tree.entries.map((entry: any) => entry.name), ["README.md"]);
    assert.equal(tree.readme, "README.md");
    const blob = await ok(ALICE, "GET", `/api/repos/alice/${R}/blob?path=README.md`);
    assert.match(blob.content, new RegExp(`# ${R}`));
    // Public repositories are readable anonymously; unknown ones are 404.
    assert.equal((await api(null, "GET", `/api/repos/alice/${R}`)).status, 200);
    assert.equal((await api(null, "GET", "/api/repos/alice/nope")).status, 404);
  });

  test("clone and push over Smart HTTP", async () => {
    await sh(work, "clone", "-q", cloneUrl(ALICE, `alice/${R}`), "demo");
    const dir = join(work, "demo");
    await sh(dir, "config", "user.name", "Alice");
    await sh(dir, "config", "user.email", "alice@example.com");
    writeFileSync(join(dir, "app.ts"), "export function greet(name: string) {\n  return `hello ${name}`;\n}\n");
    writeFileSync(join(dir, "notes.txt"), "one\ntwo\nthree\n");
    await sh(dir, "add", ".");
    await sh(dir, "commit", "-q", "-m", "Add app and notes");
    await sh(dir, "push", "-q", "origin", "main");
    mainSha = await sh(dir, "rev-parse", "HEAD");
    const commits = await ok(ALICE, "GET", `/api/repos/alice/${R}/commits`);
    assert.equal(commits.commits[0].sha, mainSha);
    assert.equal(commits.commits.length, 2);
    // Anonymous push is refused; Carol (no access) cannot push either.
    await sh(dir, "commit", "-q", "--allow-empty", "-m", "empty");
    const denied = await gitFails(dir, "push", "-q", cloneUrl(CAROL, `alice/${R}`), "main");
    assert.match(denied, /403|denied|Write access/i);
    await sh(dir, "reset", "-q", "--hard", "HEAD~1");
  });

  test("web edits: create, update, multi-file commit, branch", async () => {
    const created = await api(ALICE, "PUT", `/api/repos/alice/${R}/contents`, { path: "docs/guide.md", content: "# Guide\n" });
    assert.equal(created.status, 201, created.text);
    const blob = await ok(ALICE, "GET", `/api/repos/alice/${R}/blob?path=docs/guide.md`);
    // Updating without the current blob sha is refused.
    assert.equal((await api(ALICE, "PUT", `/api/repos/alice/${R}/contents`, { path: "docs/guide.md", content: "x" })).status, 409);
    await ok(ALICE, "PUT", `/api/repos/alice/${R}/contents`, { path: "docs/guide.md", content: "# Guide\n\nMore.\n", sha: blob.sha, message: "Expand guide" });
    const commit = await ok(ALICE, "POST", `/api/repos/alice/${R}/commits`, {
      branch: "main",
      message: "Rename notes and add a script",
      changes: [
        { path: "notes.txt", delete: true },
        { path: "docs/notes.txt", content: "one\ntwo\nthree\n" },
        { path: "run.sh", content: "#!/bin/sh\necho hi\n", executable: true },
      ],
    });
    const detail = await ok(ALICE, "GET", `/api/repos/alice/${R}/commits/${commit.commit}`);
    const renamed = detail.files.find((file: any) => file.path === "docs/notes.txt");
    assert.equal(renamed.status, "renamed");
    assert.equal(renamed.oldPath, "notes.txt");
    await ok(ALICE, "POST", `/api/repos/alice/${R}/branches`, { name: "feature/greeting", from: "main" });
    const branches = await ok(ALICE, "GET", `/api/repos/alice/${R}/branches`);
    assert.deepEqual(branches.branches.map((branch: any) => branch.name).sort(), ["feature/greeting", "main"]);
    // A read-only token cannot write.
    assert.equal((await api("alice-readonly", "POST", `/api/repos/alice/${R}/branches`, { name: "nope" })).status, 403);
  });

  test("file history, blame and archives", async () => {
    const history = await ok(ALICE, "GET", `/api/repos/alice/${R}/history?path=docs/notes.txt`);
    assert.deepEqual(history.commits.map((commit: any) => commit.status), ["renamed", "added"]);
    assert.equal(history.commits[1].path, "notes.txt");
    const blame = await ok(ALICE, "GET", `/api/repos/alice/${R}/blame?path=app.ts`);
    assert.equal(blame.lines, 3);
    assert.equal(blame.ranges[0].commit, mainSha);
    const zip = await gfetch(`${BASE}/api/repos/alice/${R}/archive?format=zip`);
    assert.equal(zip.status, 200);
    const bytes = new Uint8Array(await zip.arrayBuffer());
    assert.deepEqual([...bytes.slice(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
    const zipPath = join(work, "demo.zip");
    writeFileSync(zipPath, bytes);
    const listing = execFileSync("python3", ["-c", "import sys,zipfile;print('\\n'.join(sorted(zipfile.ZipFile(sys.argv[1]).namelist())))", zipPath], { encoding: "utf8" });
    assert.match(listing, new RegExp(`${R}-main/docs/guide.md`));
    const tgz = await gfetch(`${BASE}/api/repos/alice/${R}/archive?format=tar.gz`);
    const tgzPath = join(work, "demo.tgz");
    writeFileSync(tgzPath, new Uint8Array(await tgz.arrayBuffer()));
    assert.match(execFileSync("tar", ["-tzf", tgzPath], { encoding: "utf8" }), new RegExp(`${R}-main/run.sh`));
  });

  test("collaborators, pull requests, line comments, reviews and rebase merge", async () => {
    await ok(ALICE, "PUT", `/api/repos/alice/${R}/collaborators/bob`, { permission: "write" });
    const pullFile = await ok(BOB, "PUT", `/api/repos/alice/${R}/contents`, {
      path: "app.ts", branch: "feature/greeting",
      content: "export function greet(name: string) {\n  return `hello, ${name}!`;\n}\n",
      sha: (await ok(BOB, "GET", `/api/repos/alice/${R}/blob?path=app.ts&ref=feature/greeting`)).sha,
    });
    assert.ok(pullFile.commit);
    const pr = await ok(BOB, "POST", `/api/repos/alice/${R}/pulls`, { title: "Friendlier greeting", body: "Adds punctuation", head: "feature/greeting", base: "main" });
    const number = pr.item.number;
    const files = await ok(BOB, "GET", `/api/repos/alice/${R}/pulls/${number}/files`);
    assert.deepEqual(files.files.map((file: any) => file.path), ["app.ts"]);
    const mergeable = await ok(ALICE, "GET", `/api/repos/alice/${R}/pulls/${number}/mergeability`);
    assert.equal(mergeable.mergeable, true);
    await ok(ALICE, "POST", `/api/repos/alice/${R}/pulls/${number}/reviews`, {
      state: "approved", body: "Nice", comments: [{ path: "app.ts", line: 2, body: "Love the comma" }],
    });
    const comment = await ok(BOB, "POST", `/api/repos/alice/${R}/pulls/${number}/comments`, { body: "Thanks!", inReplyTo: undefined, path: "app.ts", line: 1 });
    await ok(ALICE, "POST", `/api/repos/alice/${R}/pulls/${number}/comments`, { body: "reply", inReplyTo: comment.comment.id });
    const detail = await ok(ALICE, "GET", `/api/repos/alice/${R}/pulls/${number}`);
    assert.equal(detail.reviews[0].state, "approved");
    assert.equal(detail.comments.filter((c: any) => c.path === "app.ts").length, 3);
    // Bob cannot approve his own pull request.
    assert.equal((await api(BOB, "POST", `/api/repos/alice/${R}/pulls/${number}/reviews`, { state: "approved" })).status, 422);
    const merged = await ok(ALICE, "POST", `/api/repos/alice/${R}/pulls/${number}/merge`, { method: "rebase", deleteBranch: true });
    assert.equal(merged.item.state, "merged");
    assert.equal(merged.branchDeleted, true);
    const log = await ok(ALICE, "GET", `/api/repos/alice/${R}/commits`);
    assert.equal(log.commits[0].sha, merged.sha);
    assert.equal(log.commits[0].parents.length, 1, "rebase merges are linear");
  });

  test("forks and pull requests from forks", async () => {
    const fork = await api(BOB, "POST", `/api/repos/alice/${R}/forks`, {});
    assert.equal(fork.status, 201, fork.text);
    const dir = join(work, "bob-demo");
    await sh(work, "clone", "-q", cloneUrl(BOB, `bob/${R}`), "bob-demo");
    await sh(dir, "config", "user.name", "Bob");
    await sh(dir, "config", "user.email", "bob@example.com");
    await sh(dir, "checkout", "-q", "-b", "docs-typo");
    writeFileSync(join(dir, "docs/guide.md"), "# Guide\n\nMore words.\n");
    await sh(dir, "commit", "-q", "-am", "Fix guide");
    await sh(dir, "push", "-q", "origin", "docs-typo");
    const pr = await ok(BOB, "POST", `/api/repos/alice/${R}/pulls`, { title: "Guide fix (fixes #1)", headRepo: `bob/${R}`, head: "docs-typo", base: "main" });
    const number = pr.item.number;
    const files = await ok(ALICE, "GET", `/api/repos/alice/${R}/pulls/${number}/files`);
    assert.deepEqual(files.files.map((file: any) => file.path), ["docs/guide.md"]);
    // A new push to the fork updates the pull request.
    writeFileSync(join(dir, "docs/extra.md"), "extra\n");
    await sh(dir, "add", ".");
    await sh(dir, "commit", "-q", "-m", "Add extra");
    await sh(dir, "push", "-q", "origin", "docs-typo");
    const head = await sh(dir, "rev-parse", "HEAD");
    await eventually(async () => (await ok(ALICE, "GET", `/api/repos/alice/${R}/pulls/${number}`)).item.head_sha === head, "fork PR head sync");
    const merged = await ok(ALICE, "POST", `/api/repos/alice/${R}/pulls/${number}/merge`, { method: "squash" });
    assert.equal(merged.item.state, "merged");
    const guide = await ok(ALICE, "GET", `/api/repos/alice/${R}/blob?path=docs/guide.md`);
    assert.match(guide.content, /More words/);
  });

  test("webhooks are signed", async () => {
    const hook = await ok(ALICE, "POST", `/api/repos/alice/${R}/hooks`, { url: receiverUrl, events: ["push", "issue"], secret: "s3cret-s3cret-s3cret" });
    await ok(ALICE, "PUT", `/api/repos/alice/${R}/contents`, { path: "hooked.txt", content: "hi\n" });
    const delivery = await eventually(async () => (await allDeliveries()).find((d) => d.event === "push" && d.payload.ref === "refs/heads/main"), "push webhook");
    const expected = "sha256=" + createHmac("sha256", "s3cret-s3cret-s3cret").update(delivery.body).digest("hex");
    assert.equal(delivery.signature, expected);
    const log = await ok(ALICE, "GET", `/api/repos/alice/${R}/hooks/${hook.hook.id}/deliveries`);
    assert.ok(log.deliveries.some((d: any) => d.status === "delivered"));
  });

  test("agents: assignment dispatches a task with a scoped credential; the agent proposes a change", async () => {
    await ok(ALICE, "POST", `/api/repos/alice/${R}/hooks`, { kind: "agent", name: "fixer", url: receiverUrl, secret: "agent-secret-agent-secret" });
    const issue = await ok(ALICE, "POST", `/api/repos/alice/${R}/issues`, { title: "Greeting should wave", body: "Add a wave emoji" });
    await ok(ALICE, "PATCH", `/api/repos/alice/${R}/issues/${issue.item.number}`, { assignedAgent: "fixer" });
    const task = await eventually(async () => (await allDeliveries()).find((d) => d.event === "agent.task" && d.payload.action === "assigned"), "agent task");
    const payload = task.payload;
    assert.ok(payload.credentials.token.startsWith("inds_rt_"));
    assert.match(payload.task.instructions, /Fixes #/);
    const workspace = payload.task.workspace;
    const token = payload.credentials.token;

    // The credential cannot touch the main repository, only its workspace.
    assert.equal((await api(token, "PUT", `/api/repos/alice/${R}/contents`, { path: "x.txt", content: "x" })).status, 403);
    const dir = join(work, "agent");
    await sh(work, "clone", "-q", "--branch", workspace.branch, cloneUrl(token, workspace.repository), "agent");
    await sh(dir, "config", "user.name", "fixer");
    await sh(dir, "config", "user.email", "fixer@agents");
    const app = readFileSync(join(dir, "app.ts"), "utf8").replace("!`", "! 👋`");
    writeFileSync(join(dir, "app.ts"), app);
    await sh(dir, "commit", "-q", "-am", "Wave");
    await sh(dir, "push", "-q", "origin", workspace.branch);

    const overlaps = await ok(token, "GET", `/api/repos/alice/${R}/overlaps?paths=app.ts`);
    assert.equal(overlaps.overlaps[0]?.kind, "workspace");

    const pr = await ok(token, "POST", `/api/repos/alice/${R}/pulls`, {
      title: "Wave in greeting", body: `Fixes #${issue.item.number}`, workspace: workspace.id, context: "Smallest change that satisfies the issue",
    });
    assert.equal(pr.item.agent, "fixer");
    assert.equal(pr.item.cross_repository, true);
    // Changes requested on the agent's PR wake it again, limited to its branch.
    await ok(BOB, "POST", `/api/repos/alice/${R}/pulls/${pr.item.number}/reviews`, { state: "changes_requested", body: "Use a period too" });
    const followUp = await eventually(async () => (await allDeliveries()).find((d) => d.event === "agent.task" && d.payload.action === "changes_requested"), "changes_requested task");
    assert.equal(followUp.payload.task.pull_request.number, pr.item.number);

    const merged = await ok(ALICE, "POST", `/api/repos/alice/${R}/pulls/${pr.item.number}/merge`, { method: "merge" });
    assert.deepEqual(merged.closedIssues, [issue.item.number]);
    const closed = await ok(ALICE, "GET", `/api/repos/alice/${R}/issues/${issue.item.number}`);
    assert.equal(closed.item.state, "closed");
  });

  test("agent bridge: an assigned issue becomes a pull request with no human steps", { skip: LIVE && "needs a public bridge URL" }, async () => {
    const bridge = spawn(process.execPath, [join(ROOT, "examples/agent-bridge/bridge.ts")], {
      env: {
        ...process.env, PORT: "8789", AGENT_SECRET: "bridge-secret-bridge-secret",
        AGENT_COMMAND: `printf '\\nHandled by the bridge.\\n' >> README.md && git commit -qam "Note from the bridge"`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      await new Promise((resolve) => bridge.stdout!.once("data", resolve));
      await ok(ALICE, "POST", `/api/repos/alice/${R}/hooks`, { kind: "agent", name: "bridgebot", url: "http://127.0.0.1:8789/", secret: "bridge-secret-bridge-secret" });
      const issue = await ok(ALICE, "POST", `/api/repos/alice/${R}/issues`, { title: "Add a note to the README" });
      await ok(ALICE, "PATCH", `/api/repos/alice/${R}/issues/${issue.item.number}`, { assignedAgent: "bridgebot" });
      const pull = await eventually(async () => {
        const pulls = await ok(ALICE, "GET", `/api/repos/alice/${R}/pulls`);
        return pulls.items.find((item: any) => item.agent === "bridgebot");
      }, "bridge pull request", 60000);
      assert.equal(pull.body, `Fixes #${issue.item.number}`);
      const files = await ok(ALICE, "GET", `/api/repos/alice/${R}/pulls/${pull.number}/files`);
      assert.deepEqual(files.files.map((file: any) => file.path), ["README.md"]);
    } finally {
      bridge.kill();
    }
  });

  test("deploy keys, archive, rename and default branch", async () => {
    const key = await ok(ALICE, "POST", `/api/repos/alice/${R}/keys`, { title: "ci", permission: "read" });
    await sh(work, "clone", "-q", cloneUrl(key.token, `alice/${R}`), "via-key");
    const dir = join(work, "via-key");
    await sh(dir, "config", "user.name", "ci");
    await sh(dir, "config", "user.email", "ci@example.com");
    await sh(dir, "commit", "-q", "--allow-empty", "-m", "nope");
    assert.match(await gitFails(dir, "push", "-q", "origin", "main"), /403|denied|Write access/i);
    assert.equal((await api(key.token, "POST", `/api/repos/alice/${R}/issues`, { title: "from a key" })).status, 403);

    await ok(ALICE, "POST", `/api/repos/alice/${R}/branches`, { name: "trunk", from: "main" });
    await ok(ALICE, "PATCH", `/api/repos/alice/${R}`, { defaultBranch: "trunk" });
    await sh(work, "clone", "-q", cloneUrl(ALICE, `alice/${R}`), "trunk-clone");
    assert.equal(await sh(join(work, "trunk-clone"), "rev-parse", "--abbrev-ref", "HEAD"), "trunk");

    await ok(ALICE, "PATCH", `/api/repos/alice/${R}`, { name: `${R}2` });
    assert.equal((await ok(ALICE, "GET", `/api/repos/alice/${R}`)).repository.name, `${R}2`, "old name redirects");
    await ok(ALICE, "PATCH", `/api/repos/alice/${R}2`, { archived: true });
    assert.equal((await api(ALICE, "POST", `/api/repos/alice/${R}2/issues`, { title: "x" })).status, 409);
    await ok(ALICE, "PATCH", `/api/repos/alice/${R}2`, { archived: false, name: R, defaultBranch: "main" });
  });

  test("releases with assets", async () => {
    const release = await ok(ALICE, "POST", `/api/repos/alice/${R}/releases`, { tag: "v1.0.0", name: "First", body: "Notes" });
    const upload = await api(ALICE, "PUT", `/api/repos/alice/${R}/releases/${release.release.id}/assets/hello.txt`, new TextEncoder().encode("hello asset"), { "content-type": "text/plain" });
    assert.equal(upload.status, 201, upload.text);
    const download = await gfetch(`${BASE}/api/repos/alice/${R}/releases/${release.release.id}/assets/hello.txt`);
    assert.equal(await download.text(), "hello asset");
    const latest = await ok(null, "GET", `/api/repos/alice/${R}/releases/latest`);
    assert.equal(latest.release.tag, "v1.0.0");
    const tags = await ok(ALICE, "GET", `/api/repos/alice/${R}/branches`);
    assert.ok(tags.tags.some((tag: any) => tag.name === "v1.0.0"));
  });

  test("Git LFS round trip", async () => {
    const dir = join(work, "demo");
    await sh(dir, "pull", "-q", "--rebase", "origin", "main");
    const content = Buffer.from("large binary-ish content ".repeat(1000));
    const oid = createHash("sha256").update(content).digest("hex");
    const batch = await gfetch(`${BASE}/alice/${R}.git/info/lfs/objects/batch`, {
      method: "POST",
      headers: { authorization: `Bearer ${ALICE}`, "content-type": "application/vnd.git-lfs+json", accept: "application/vnd.git-lfs+json" },
      body: JSON.stringify({ operation: "upload", transfers: ["basic"], objects: [{ oid, size: content.length }] }),
    });
    assert.equal(batch.status, 200);
    const plan = await batch.json() as any;
    const upload = plan.objects[0].actions.upload;
    const put = await gfetch(upload.href, { method: "PUT", headers: upload.header, body: new Uint8Array(content) as unknown as BodyInit });
    assert.ok(put.status < 300, `upload ${put.status}`);
    if (plan.objects[0].actions.verify) {
      const verify = plan.objects[0].actions.verify;
      const response = await gfetch(verify.href, { method: "POST", headers: { ...verify.header, "content-type": "application/vnd.git-lfs+json" }, body: JSON.stringify({ oid, size: content.length }) });
      assert.ok(response.status < 300, `verify ${response.status}`);
    }
    // Commit a pointer and read the object back through the raw endpoint.
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${content.length}\n`;
    await ok(ALICE, "PUT", `/api/repos/alice/${R}/contents`, { path: "big.bin", content: pointer });
    const blob = await ok(ALICE, "GET", `/api/repos/alice/${R}/blob?path=big.bin`);
    assert.equal(blob.lfs.oid, oid);
    assert.equal(blob.lfs.stored, true);
    const raw = await gfetch(`${BASE}/api/repos/alice/${R}/raw?path=big.bin`);
    assert.equal(Buffer.from(await raw.arrayBuffer()).equals(content), true);
  });

  test("code search over the default branch", async () => {
    const status = await eventually(async () => {
      const result = await ok(ALICE, "GET", `/api/repos/alice/${R}/search/status`);
      return result.index.status === "idle" && result.files > 0 ? result : null;
    }, "search index", 60000);
    assert.ok(status.files >= 4);
    const hits = await ok(ALICE, "GET", `/api/repos/alice/${R}/search/code?q=greet`);
    assert.equal(hits.results[0].path, "app.ts");
    assert.equal(hits.results[0].lines[0].line, 1);
    const global = await ok(null, "GET", "/api/search/code?q=Guide");
    assert.ok(global.results.some((result: any) => result.path === "docs/guide.md"));
    assert.equal((await api(ALICE, "GET", `/api/repos/alice/${R}/search/code?q=ab`)).status, 400);
    if (LIVE) {
      // Embeddings (Workers AI) in Vectorize become queryable after a short delay.
      const semantic = await eventually(async () => {
        const result = await ok(ALICE, "GET", `/api/repos/alice/${R}/search/semantic?q=${encodeURIComponent("function that says hello to a person")}`);
        return result.results.some((hit: any) => hit.path === "app.ts") ? result : null;
      }, "semantic search", 120000);
      assert.match(semantic.results.find((hit: any) => hit.path === "app.ts").text, /greet/);
    }
  });

  test("MCP: initialize, list tools, call tools", async () => {
    const rpc = async (method: string, params?: object, token = ALICE) => {
      const response = await gfetch(`${BASE}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return { status: response.status, body: await response.json() as any };
    };
    const unauthenticated = await gfetch(`${BASE}/mcp`, { method: "POST", body: "{}" });
    assert.equal(unauthenticated.status, 401);
    assert.match(unauthenticated.headers.get("www-authenticate") ?? "", /resource_metadata=/);
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.equal(init.body.result.protocolVersion, "2025-06-18");
    const tools = await rpc("tools/list");
    assert.ok(tools.body.result.tools.length > 25);
    const file = await rpc("tools/call", { name: "read_file", arguments: { repo: `alice/${R}`, path: "app.ts" } });
    assert.equal(file.body.result.isError, false);
    assert.match(file.body.result.structuredContent.content, /greet/);
    const search = await rpc("tools/call", { name: "search_code", arguments: { repo: `alice/${R}`, query: "greet" } });
    assert.equal(search.body.result.structuredContent.results[0].path, "app.ts");
    const denied = await rpc("tools/call", { name: "create_branch", arguments: { repo: `alice/${R}`, name: "x" } }, CAROL);
    assert.equal(denied.body.result.isError, true);
    const metadata = await ok(null, "GET", "/.well-known/oauth-protected-resource/mcp");
    assert.deepEqual(metadata.scopes_supported, ["openid", "email", "profile"]);
  });

  test("stars, profiles and private repositories", async () => {
    await ok(BOB, "PUT", `/api/repos/alice/${R}/star`);
    const owner = await ok(null, "GET", "/api/owners/alice");
    assert.ok(owner.repositories.some((repo: any) => repo.name === R && repo.star_count === 1));
    await ok(ALICE, "POST", "/api/repos", { name: `${R}-secret`, visibility: "private", owner: "acme", ownerType: "org" });
    assert.equal((await api(null, "GET", `/api/repos/acme/${R}-secret`)).status, 404);
    assert.equal((await api(CAROL, "GET", `/api/repos/acme/${R}-secret`)).status, 404);
    assert.equal((await api(ALICE, "GET", `/api/repos/acme/${R}-secret`)).status, 200);
  });

  test("mirrors: imported threads keep numbers, authors and dates; re-imports update in place", async () => {
    const M = `${R}-mirror`;
    const path = `/api/repos/alice/${M}`;
    await ok(ALICE, "POST", "/api/repos", { name: M, visibility: "private" });
    await ok(ALICE, "PUT", `${path}/collaborators/bob`, { permission: "write" });
    // Only admins import.
    assert.equal((await api(BOB, "POST", `${path}/mirror`, { source: "https://github.com/octo/demo" })).status, 403);

    // Git first: branches plus the source's pull request heads.
    const dir = join(work, "demo");
    const head = await sh(dir, "rev-parse", "HEAD");
    const base = await sh(dir, "rev-parse", "HEAD~1");
    await ok(ALICE, "POST", `${path}/mirror`, { source: "https://github.com/octo/demo" });
    await sh(dir, "push", "-q", cloneUrl(ALICE, `alice/${M}`), `${base}:refs/heads/main`, `${head}:refs/pull/2/head`);
    const denied = await gitFails(dir, "push", "-q", cloneUrl(BOB, `alice/${M}`), `${head}:refs/heads/main`);
    assert.match(denied, /mirrors https:\/\/github.com\/octo\/demo/);

    const t = (day: number) => `2020-01-0${day}T10:00:00Z`;
    const pull = (comments: any[]) => ({
      kind: "pull", number: 2, title: "Add app", body: "Fixes #1 @fixer", state: "merged", author: "octocat",
      createdAt: t(2), updatedAt: t(4), mergedAt: t(4), mergedBy: "hubot", base: "main", head: "octocat:feature",
      baseSha: base, headSha: head, mergedSha: head,
      reviews: [{ id: "r1", author: "hubot", state: "approved", body: "LGTM", commitSha: head, createdAt: t(3) }],
      comments,
    });
    const lineComment = { id: "c10", author: "hubot", body: "nit", createdAt: t(3), path: "app.ts", line: 2, side: "new", commitSha: head, reviewId: "r1" };
    const reply = { id: "c11", author: "octocat", body: "fixed", createdAt: t(3), path: "app.ts", line: 2, side: "new", commitSha: head, inReplyTo: "c10" };
    const first = await ok(ALICE, "POST", `${path}/mirror`, {
      threads: [
        { kind: "issue", number: 1, title: "Bug", body: "@fixer please look", state: "closed", author: "octocat", createdAt: t(1), updatedAt: t(4), closedAt: t(4),
          comments: [{ id: "c1", author: "hubot", body: "first", createdAt: t(2) }, { id: "c2", author: "octocat", body: "second", createdAt: t(3) }] },
        pull([lineComment, reply, { id: "c12", author: "octocat", body: "merging", createdAt: t(4) }]),
        { kind: "discussion", number: 3, title: "Ideas", body: "", state: "open", author: "octocat", category: "ideas", createdAt: t(5), comments: [] },
      ],
      releases: [{ tag: "v1.0.0", name: "One", body: "notes", author: "octocat", targetSha: head, createdAt: t(4), publishedAt: t(4) }],
      wiki: [{ title: "Home", content: "# Welcome", author: "octocat", updatedAt: t(5) }],
    });
    assert.equal(first.threads, 3);
    assert.equal(first.releases[0].tag, "v1.0.0");

    const issue = await ok(ALICE, "GET", `${path}/issues/1`);
    assert.equal(issue.item.author_name, "octocat");
    assert.equal(issue.item.created_at, "2020-01-01 10:00:00");
    assert.equal(issue.item.state, "closed");
    assert.deepEqual(issue.comments.map((c: any) => [c.author_name, c.body]), [["hubot", "first"], ["octocat", "second"]]);
    const pr = await ok(ALICE, "GET", `${path}/pulls/2`);
    assert.equal(pr.item.state, "merged");
    assert.equal(pr.item.merged_by, "hubot");
    assert.equal(pr.reviews[0].state, "approved");
    const [nit, fixed] = pr.comments.filter((c: any) => c.path === "app.ts");
    assert.equal(fixed.in_reply_to, nit.id);
    const files = await ok(ALICE, "GET", `${path}/pulls/2/files`);
    assert.ok(files.files.length > 0, "merged mirror pull requests have a diff");
    assert.equal((await ok(ALICE, "GET", `${path}/discussions/3`)).item.category, "ideas");
    assert.equal((await ok(ALICE, "GET", `${path}/wiki/home`)).page.content, "# Welcome");
    assert.equal((await ok(ALICE, "GET", `${path}/releases/tags/v1.0.0`)).release.name, "One");
    // Mirrored @mentions are not commands: no agent was dispatched and no workspace exists.
    assert.equal((await ok(ALICE, "GET", `${path}/workspaces`)).workspaces.length, 0);

    // Re-import: an edited comment updates, a deleted one goes, nothing duplicates; issue #1 became a discussion.
    await ok(ALICE, "POST", `${path}/mirror`, {
      threads: [
        pull([{ ...lineComment, body: "nit (edited)" }, reply]),
        { kind: "discussion", number: 1, title: "Bug", body: "", state: "open", author: "octocat", createdAt: t(1), comments: [] },
      ],
      releases: [],
      wiki: [],
    });
    const again = await ok(ALICE, "GET", `${path}/pulls/2`);
    assert.deepEqual(again.comments.map((c: any) => c.body), ["nit (edited)", "fixed"]);
    assert.equal(again.comments[1].in_reply_to, again.comments[0].id);
    assert.equal(again.reviews.length, 1);
    assert.equal((await api(ALICE, "GET", `${path}/issues/1`)).status, 404);
    assert.equal((await ok(ALICE, "GET", `${path}/discussions/1`)).item.title, "Bug");
    assert.equal((await ok(ALICE, "GET", `${path}/releases`)).releases.length, 0);
    assert.equal((await ok(ALICE, "GET", `${path}/wiki`)).pages.length, 0);

    // The source owns the number sequence and merges.
    assert.equal((await api(ALICE, "POST", `${path}/issues`, { title: "native" })).status, 409);
    assert.equal((await api(ALICE, "POST", `${path}/pulls/2/merge`, { method: "merge" })).status, 409);
    assert.equal((await ok(ALICE, "GET", path)).repository.mirror_of, "https://github.com/octo/demo");
  });
});
