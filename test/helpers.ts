// Test fixtures backed by real Git: temporary repositories, an ObjectReader
// that mirrors the Artifacts binding, and a Smart HTTP server (git http-backend).

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ObjectReader } from "../src/history.ts";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trimEnd();
}

export function gitBytes(cwd: string, ...args: string[]): Buffer {
  return execFileSync("git", args, { cwd, env: GIT_ENV, maxBuffer: 64 * 1024 * 1024 });
}

export function gitInput(cwd: string, input: Uint8Array, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, input, encoding: "utf8" }).trimEnd();
}

/** A bare repository plus a work tree that pushes to it. */
export class Fixture {
  readonly root = mkdtempSync(join(tmpdir(), "forge-test-"));
  readonly bare = join(this.root, "repo.git");
  readonly work = join(this.root, "work");
  private clock = 1_700_000_000;

  constructor() {
    mkdirSync(this.work);
    git(this.root, "init", "-q", "--bare", "-b", "main", this.bare);
    git(this.bare, "config", "http.receivepack", "true");
    git(this.work, "init", "-q", "-b", "main");
    git(this.work, "remote", "add", "origin", this.bare);
  }

  /** Commit file changes (null deletes) on the current branch with a monotonic timestamp. */
  commit(files: Record<string, string | null>, message: string): string {
    for (const [path, content] of Object.entries(files)) {
      const full = join(this.work, path);
      if (content === null) {
        git(this.work, "rm", "-q", "--", path);
      } else {
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
        git(this.work, "add", "--", path);
      }
    }
    this.clock += 60;
    const date = `${this.clock} +0000`;
    execFileSync("git", ["commit", "-q", "-m", message], {
      cwd: this.work,
      env: { ...GIT_ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
    return git(this.work, "rev-parse", "HEAD");
  }

  checkout(branch: string, create = false): void {
    git(this.work, "checkout", "-q", ...(create ? ["-b"] : []), branch);
  }

  push(...refspecs: string[]): void {
    git(this.work, "push", "-q", "origin", ...refspecs);
  }

  cleanup(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

function parseCommit(hash: string, raw: string): ArtifactsCommitMetadata {
  const split = raw.indexOf("\n\n");
  const headers = raw.slice(0, split).split("\n");
  const message = raw.slice(split + 2).replace(/\n$/, "");
  const parents: string[] = [];
  let treeHash = "";
  const ident = { name: "", email: "" };
  let author = ident;
  let committer = ident;
  let authoredAt = 0;
  let committedAt = 0;
  for (const line of headers) {
    const [key, ...rest] = line.split(" ");
    const value = rest.join(" ");
    if (key === "tree") treeHash = value;
    if (key === "parent") parents.push(value);
    const match = value.match(/^(.*) <(.*)> (\d+) [+-]\d{4}$/);
    if (key === "author" && match) {
      author = { name: match[1], email: match[2] };
      authoredAt = Number(match[3]);
    }
    if (key === "committer" && match) {
      committer = { name: match[1], email: match[2] };
      committedAt = Number(match[3]);
    }
  }
  return { hash, treeHash, message, author, committer, parents, authoredAt, committedAt };
}

function entryType(mode: string, type: string): ArtifactsTreeEntryType {
  if (type === "tree") return "tree";
  if (type === "commit") return "gitlink";
  if (mode === "120000") return "symlink";
  if (mode === "100755") return "exec";
  return "blob";
}

/** ObjectReader over a local repository, shaped like the Artifacts binding. */
export function gitReader(gitDir: string): ObjectReader & { calls: number } {
  const reader = {
    calls: 0,
    async readCommit(hash: string) {
      reader.calls += 1;
      try {
        return parseCommit(hash, gitBytes(gitDir, "cat-file", "commit", hash).toString("utf8"));
      } catch {
        return null;
      }
    },
    async readTree(hash: string) {
      reader.calls += 1;
      const out = gitBytes(gitDir, "ls-tree", "-z", hash).toString("utf8");
      return out.split("\0").filter(Boolean).map((line) => {
        const [meta, name] = line.split("\t");
        const [mode, type, objectHash] = meta.split(" ");
        return { name, mode: mode.replace(/^0+/, ""), hash: objectHash, type: entryType(mode, type) };
      });
    },
    async readBlob(hash: string) {
      reader.calls += 1;
      return new Blob([new Uint8Array(gitBytes(gitDir, "cat-file", "blob", hash))]);
    },
    async log(options: { ref?: string; limit?: number; offset?: number } = {}) {
      reader.calls += 1;
      let hashes: string[];
      try {
        hashes = git(gitDir, "log", "--first-parent", "--format=%H", `-n${options.limit ?? 50}`, `--skip=${options.offset ?? 0}`, options.ref ?? "HEAD")
          .split("\n").filter(Boolean);
      } catch {
        return [];
      }
      return Promise.all(hashes.map((hash) => reader.readCommit(hash))).then((commits) => commits.filter((c) => c !== null));
    },
  };
  return reader as unknown as ObjectReader & { calls: number };
}

/** Serve `root` over Git Smart HTTP. Requests must carry `Bearer <token>`. */
export async function startGitServer(
  root: string,
  token: string,
  options: { protocolV2?: boolean } = {}
): Promise<{ url: string; server: Server; requests: string[] }> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    requests.push(`${req.method} ${url.pathname}${url.search}`);
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end("unauthorized");
      return;
    }
    const child = spawn("git", ["http-backend"], {
      env: {
        ...GIT_ENV,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        REQUEST_METHOD: req.method ?? "GET",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        // A v2-only server advertises "version 2" even to clients that did not ask.
        GIT_PROTOCOL: options.protocolV2 ? "version=2" : String(req.headers["git-protocol"] ?? ""),
        REMOTE_USER: "test",
      },
    });
    req.pipe(child.stdin);
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.on("close", () => {
      const output = Buffer.concat(chunks);
      const split = output.indexOf("\r\n\r\n");
      const head = output.subarray(0, split).toString("utf8");
      const body = output.subarray(split + 4);
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of head.split("\r\n")) {
        const colon = line.indexOf(":");
        const name = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        if (name === "status") status = Number(value.split(" ")[0]);
        else headers[name] = value;
      }
      res.writeHead(status, headers).end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { url: `http://127.0.0.1:${port}`, server, requests };
}
