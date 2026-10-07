import { authenticate, hasPermission, repoPermission } from "./auth.ts";
import { listRefs, type RefAdvertisement } from "./gitproto.ts";
import { afterPush } from "./push.ts";
import { findRepo } from "./repos.ts";
import type { Env, Permission } from "./types.ts";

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

export async function proxyGit(request: Request, env: Env, exec: ExecutionContext): Promise<Response> {
  const incoming = new URL(request.url);
  const match = incoming.pathname.match(gitPath);
  if (!match) return new Response("Not Found", { status: 404 });

  const [, owner, name, suffix = ""] = match;
  // A browser opening the clone URL lands on the repository page instead.
  if (!suffix && (request.method === "GET" || request.method === "HEAD")) {
    return Response.redirect(new URL(`/${owner}/${name}`, incoming).toString(), 302);
  }
  const repo = await findRepo(env, owner, name);
  const principal = await authenticate(request, env);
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

  using artifact = await env.ARTIFACTS.get(repo.artifact_name);
  const info = await artifact.info();
  const token = await artifact.createToken(required === "write" ? "write" : "read", 300);
  const remote = { url: info.remote.replace(/\/$/, ""), token: token.plaintext };

  const upstream = new URL(info.remote);
  upstream.pathname = upstream.pathname.replace(/\/$/, "") + suffix;
  upstream.search = incoming.search;

  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.delete("cookie");
  headers.delete("authorization");
  headers.set("authorization", `Bearer ${token.plaintext}`);

  const isPush = request.method === "POST" && suffix === "/git-receive-pack";
  let before: RefAdvertisement | null = null;
  if (isPush) before = await listRefs(remote).catch(() => null);

  const response = await fetch(upstream, {
    method: request.method,
    headers,
    body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    redirect: "manual"
  });

  if (!isPush || !before || !response.ok || !response.body) return response;

  // Post-push work (CI, PR tracking) runs once the client has read the whole
  // receive-pack response, which is when the push has been applied.
  const { readable, writable } = new TransformStream();
  const finished = response.body.pipeTo(writable);
  exec.waitUntil(
    finished
      .then(() => afterPush(env, repo, before!, principal))
      .catch((error) => console.error("post-push processing failed", error))
  );
  return new Response(readable, response);
}
