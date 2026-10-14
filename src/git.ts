import { authenticate, hasPermission, repoPermission } from "./auth.ts";
import { shortRefName } from "./artifacts.ts";
import { concatBytes, ZERO_SHA } from "./objects.ts";
import { listRefs, readPushCommands, rewriteHeadV0, rewriteHeadV2, type RefAdvertisement, type RefUpdate } from "./gitproto.ts";
import { handleLfs, isLfsRequest } from "./lfs.ts";
import { afterPush } from "./push.ts";
import { findRepo } from "./repos.ts";
import { canPushBranch } from "./tokens.ts";
import type { AuthPrincipal, Env, Permission, RepoRow } from "./types.ts";

const gitPath = /^\/([^/]+)\/([^/]+)\.git(\/.*)?$/;

export function isGitRequest(pathname: string): boolean {
  return gitPath.test(pathname);
}

function requiredPermission(request: Request, url: URL): Permission {
  if (request.method !== "GET" && request.method !== "HEAD") {
    if (url.pathname.endsWith("/git-receive-pack")) return "write";
  }
  if (url.searchParams.get("service") === "git-receive-pack") return "write";
  return "read";
}

function gitError(status: number, message: string, challenge = false): Response {
  const headers = new Headers({ "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  if (challenge) headers.set("WWW-Authenticate", 'Basic realm="git.inds.space"');
  return new Response(message + "\n", { status, headers });
}

/** Why this push must be refused, or null if every ref update is allowed. */
function rejectPush(repo: RepoRow, principal: AuthPrincipal | null, updates: RefUpdate[]): string | null {
  for (const update of updates) {
    const branch = update.ref.startsWith("refs/heads/") ? shortRefName(update.ref) : null;
    // Mirrors carry their source's pull request heads; elsewhere the forge writes them.
    if (!branch && update.ref.startsWith("refs/pull/") && !repo.mirror_of) return `${update.ref} is managed by the forge`;
    if (branch === repo.default_branch && update.new === ZERO_SHA) return `the default branch ${branch} cannot be deleted`;
    if (principal?.token?.branches) {
      if (!branch) return `this credential may only push branches, not ${update.ref}`;
      if (!canPushBranch(principal, branch)) return `this credential may not push to ${branch}`;
    }
  }
  return null;
}

export async function proxyGit(request: Request, env: Env, exec: ExecutionContext): Promise<Response> {
  const incoming = new URL(request.url);
  if (isLfsRequest(incoming.pathname)) return handleLfs(request, env, exec);
  const match = incoming.pathname.match(gitPath);
  if (!match) return new Response("Not Found", { status: 404 });

  const [, owner, name, suffix = ""] = match;
  // A browser opening the clone URL lands on the repository page instead.
  if (!suffix && (request.method === "GET" || request.method === "HEAD")) {
    return Response.redirect(new URL(`/${owner}/${name}`, incoming).toString(), 302);
  }
  const repo = await findRepo(env, owner, name);
  const principal = await authenticate(request, env, exec);
  // Unknown and unreadable repositories look the same to callers.
  if (!repo) return principal ? gitError(404, "Repository not found") : gitError(401, "Authentication required", true);

  const required = requiredPermission(request, incoming);
  const permission = await repoPermission(env, repo, principal);
  if (!hasPermission(repo, permission, required)) {
    // Prompt for credentials only when a credential could help; a signed-in
    // caller without access gets a terminal error so Git does not loop.
    if (!principal) return gitError(401, "Authentication required", true);
    if (!hasPermission(repo, permission, "read")) return gitError(404, "Repository not found");
    return gitError(403, "Write access to this repository is required");
  }
  if (required === "write" && repo.archived) return gitError(403, "This repository is archived and read-only");
  if (required === "write" && repo.mirror_of && permission !== "admin") return gitError(403, `This repository mirrors ${repo.mirror_of}; push there`);

  using artifact = await env.ARTIFACTS.get(repo.artifact_name);
  const info = await artifact.info();
  const token = await artifact.createToken(required === "write" ? "write" : "read", 300);
  const remote = { url: info.remote.replace(/\/$/, ""), token: token.plaintext };

  const upstream = new URL(info.remote);
  upstream.pathname = upstream.pathname.replace(/\/$/, "") + suffix;
  upstream.search = incoming.search;

  const headers = new Headers(request.headers);
  for (const header of ["host", "cookie", "authorization", "x-api-key", "x-test-gate"]) headers.delete(header);
  headers.set("authorization", `Bearer ${token.plaintext}`);

  const isPush = request.method === "POST" && suffix === "/git-receive-pack";
  let body: BodyInit | null | undefined = request.method === "GET" || request.method === "HEAD" ? undefined : request.body;
  let before: RefAdvertisement | null = null;

  if (isPush && request.body) {
    let stream = request.body;
    if (request.headers.get("content-encoding") === "gzip") {
      stream = stream.pipeThrough(new DecompressionStream("gzip"));
      headers.delete("content-encoding");
      headers.delete("content-length");
    }
    const reader = stream.getReader();
    const { updates, consumed } = await readPushCommands(reader);
    const refusal = rejectPush(repo, principal, updates);
    if (refusal) {
      await reader.cancel().catch(() => undefined);
      return gitError(403, `Push rejected: ${refusal}`);
    }
    before = await listRefs(remote).catch(() => null);
    body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(consumed);
      },
      async pull(controller) {
        const { value, done } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
  }

  // Ref listings: point HEAD at the forge's default branch (Artifacts' own
  // HEAD is fixed at creation), so clones check out the branch users chose.
  const isV2 = (request.headers.get("git-protocol") ?? "").includes("version=2");
  const isDiscovery = request.method === "GET" && suffix === "/info/refs" && incoming.searchParams.get("service") === "git-upload-pack";
  let isLsRefs = false;
  if (isV2 && request.method === "POST" && suffix === "/git-upload-pack" && request.body && request.headers.get("content-encoding") !== "gzip") {
    const bytes = new Uint8Array(await request.arrayBuffer());
    isLsRefs = new TextDecoder().decode(bytes.subarray(0, 64)).includes("command=ls-refs");
    body = bytes;
  }

  const response = await fetch(upstream, { method: request.method, headers, body, redirect: "manual" });

  if ((isDiscovery && !isV2) || isLsRefs) {
    if (!response.ok) return response;
    const original = new Uint8Array(await response.arrayBuffer());
    const headRef = `refs/heads/${repo.default_branch}`;
    const rewritten = isLsRefs ? rewriteHeadV2(original, headRef) : rewriteHeadV0(original, headRef);
    const out = new Headers(response.headers);
    out.delete("content-length");
    return new Response(concatBytes([rewritten]), { status: response.status, headers: out });
  }

  if (!isPush || !before || !response.ok || !response.body) return response;

  // Post-push work runs once the client has read the whole receive-pack
  // response, which is when the push has been applied.
  const snapshot = before;
  const { readable, writable } = new TransformStream();
  const finished = response.body.pipeTo(writable);
  exec.waitUntil(
    finished
      .then(() => afterPush(env, exec, repo, snapshot, principal))
      .catch((error) => console.error("post-push processing failed", error))
  );
  return new Response(readable, response);
}
