// Local stand-in for the Artifacts service, for `wrangler dev` and end-to-end
// tests: bare repositories on disk, Git Smart HTTP through `git http-backend`,
// and a JSON endpoint the Worker's emulator shim calls for binding methods.
//
//   node test/emulator/artifacts-server.ts [port] [dataDir]

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, gitBytes, gitReader } from "../helpers.ts";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

class EmulatorError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  pdf: "application/pdf", txt: "text/plain", md: "text/markdown", json: "application/json",
};

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export async function startArtifactsEmulator(options: { port?: number; dataDir?: string } = {}): Promise<{ url: string; server: Server; dataDir: string; close: () => void }> {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "artifacts-emulator-"));
  mkdirSync(dataDir, { recursive: true });
  const tokens = new Map<string, { repo: string; scope: "read" | "write"; expires: number }>();
  let base = "";

  const repoDir = (name: string) => {
    if (!NAME.test(name)) throw new EmulatorError("INVALID_REPO_NAME", `invalid repo name ${name}`);
    return join(dataDir, `${name}.git`);
  };
  const requireRepo = (name: string) => {
    const dir = repoDir(name);
    if (!existsSync(dir)) throw new EmulatorError("NOT_FOUND", `repo ${name} not found`);
    return dir;
  };
  const mintToken = (repo: string, scope: "read" | "write", ttl = 86400) => {
    const plaintext = `art_${crypto.randomUUID().replace(/-/g, "")}`;
    const expires = Date.now() + ttl * 1000;
    tokens.set(plaintext, { repo, scope, expires });
    return { id: plaintext.slice(-12), plaintext, scope, expiresAt: new Date(expires).toISOString() };
  };
  const info = (name: string) => {
    const dir = requireRepo(name);
    const head = git(dir, "symbolic-ref", "HEAD").replace("refs/heads/", "");
    return {
      id: name, name, description: null, defaultBranch: head, createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(), lastPushAt: null, source: null, readOnly: false, remote: `${base}/git/${name}.git`,
    };
  };
  const prepare = (dir: string) => {
    git(dir, "config", "http.receivepack", "true");
    git(dir, "config", "uploadpack.allowAnySHA1InWant", "true");
  };

  const ops: Record<string, (args: any) => unknown> = {
    create: ({ name, opts }) => {
      const dir = repoDir(name);
      if (existsSync(dir)) throw new EmulatorError("ALREADY_EXISTS", `${name} exists`);
      execFileSync("git", ["init", "-q", "--bare", "-b", opts?.setDefaultBranch || "main", dir]);
      prepare(dir);
      return { ...info(name), token: mintToken(name, "write").plaintext };
    },
    exists: ({ name }) => {
      requireRepo(name);
      return true;
    },
    delete: ({ name }) => {
      const dir = repoDir(name);
      if (!existsSync(dir)) return false;
      rmSync(dir, { recursive: true, force: true });
      return true;
    },
    import: ({ source, target }) => {
      const dir = repoDir(target.name);
      if (existsSync(dir)) throw new EmulatorError("ALREADY_EXISTS", `${target.name} exists`);
      const args = ["clone", "-q", "--bare"];
      if (source.branch) args.push("--single-branch", "--branch", source.branch);
      if (source.depth) args.push("--depth", String(source.depth));
      try {
        execFileSync("git", [...args, source.url, dir], { stdio: "pipe" });
      } catch (error) {
        throw new EmulatorError("INVALID_URL", String((error as Error).message).slice(0, 200));
      }
      prepare(dir);
      return { ...info(target.name), token: mintToken(target.name, "write").plaintext };
    },
    fork: ({ name, target, opts }) => {
      const from = requireRepo(name);
      const dir = repoDir(target);
      if (existsSync(dir)) throw new EmulatorError("ALREADY_EXISTS", `${target} exists`);
      const head = git(from, "symbolic-ref", "HEAD").replace("refs/heads/", "");
      const single = opts?.defaultBranchOnly !== false && git(from, "for-each-ref", "refs/heads").length > 0;
      execFileSync("git", ["clone", "-q", "--bare", ...(single ? ["--single-branch", "--branch", head] : []), from, dir], { stdio: "pipe" });
      prepare(dir);
      return { ...info(target), token: mintToken(target, "write").plaintext };
    },
    info: ({ name }) => info(name),
    createToken: ({ name, scope, ttl }) => {
      requireRepo(name);
      return mintToken(name, scope === "read" ? "read" : "write", ttl ?? 86400);
    },
    readCommit: async ({ name, hash }) => gitReader(requireRepo(name)).readCommit(hash),
    readTree: async ({ name, hash }) => {
      try {
        return await gitReader(requireRepo(name)).readTree(hash);
      } catch {
        return null;
      }
    },
    readBlob: ({ name, hash }) => {
      try {
        return { base64: gitBytes(requireRepo(name), "cat-file", "blob", hash).toString("base64") };
      } catch {
        return null;
      }
    },
    readFile: ({ name, ref, path }) => {
      const dir = requireRepo(name);
      try {
        if (git(dir, "cat-file", "-t", `${ref}:${path}`) !== "blob") return null;
        const bytes = gitBytes(dir, "cat-file", "blob", `${ref}:${path}`);
        const ext = path.split(".").pop()?.toLowerCase() ?? "";
        return { base64: bytes.toString("base64"), type: TYPES[ext] ?? "application/octet-stream" };
      } catch {
        return null;
      }
    },
    log: async ({ name, opts }) => gitReader(requireRepo(name)).log(opts ?? {}),
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (req.method === "POST" && url.pathname === "/rpc") {
        const { op, args } = JSON.parse((await readBody(req)).toString("utf8"));
        const handler = ops[op];
        if (!handler) throw new EmulatorError("INVALID_INPUT", `unknown op ${op}`);
        const result = await handler(args ?? {});
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result: result ?? null }));
        return;
      }

      const match = url.pathname.match(/^\/git\/([^/]+)\.git(\/.*)$/);
      if (!match) {
        res.writeHead(404).end("not found");
        return;
      }
      const [, name, suffix] = match;
      const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
      const grant = tokens.get(token);
      const push = suffix === "/git-receive-pack" || url.searchParams.get("service") === "git-receive-pack";
      if (!grant || grant.repo !== name || grant.expires < Date.now() || (push && grant.scope !== "write")) {
        res.writeHead(401, { "www-authenticate": 'Basic realm="artifacts"' }).end("unauthorized");
        return;
      }
      requireRepo(name);
      const child = spawn("git", ["http-backend"], {
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_PROJECT_ROOT: dataDir,
          GIT_HTTP_EXPORT_ALL: "1",
          REQUEST_METHOD: req.method ?? "GET",
          PATH_INFO: `/${name}.git${suffix}`,
          QUERY_STRING: url.search.slice(1),
          CONTENT_TYPE: req.headers["content-type"] ?? "",
          HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"] ?? ""),
          GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
          REMOTE_USER: "artifacts",
        },
      });
      req.pipe(child.stdin);
      const chunks: Buffer[] = [];
      child.stdout.on("data", (chunk) => chunks.push(chunk));
      child.stderr.on("data", (chunk) => process.stderr.write(chunk));
      child.on("close", () => {
        const output = Buffer.concat(chunks);
        const split = output.indexOf("\r\n\r\n");
        const head = output.subarray(0, split).toString("utf8");
        const body = output.subarray(split + 4);
        let status = 200;
        const headers: Record<string, string> = {};
        for (const line of head.split("\r\n")) {
          const colon = line.indexOf(":");
          const key = line.slice(0, colon).trim().toLowerCase();
          const value = line.slice(colon + 1).trim();
          if (key === "status") status = Number(value.split(" ")[0]);
          else if (key) headers[key] = value;
        }
        res.writeHead(status, headers).end(body);
      });
    } catch (error) {
      const code = error instanceof EmulatorError ? error.code : "INTERNAL_ERROR";
      if (code === "INTERNAL_ERROR") console.error(error);
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { code, message: (error as Error).message } }));
    }
  });

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  return { url: base, server, dataDir, close: () => server.close() };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const emulator = await startArtifactsEmulator({ port: Number(process.argv[2] ?? 8790), dataDir: process.argv[3] });
  console.log(`artifacts emulator on ${emulator.url} (data in ${emulator.dataDir})`);
}
