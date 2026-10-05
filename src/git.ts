import { authenticate, canAccessRepo } from "./auth";
import { findRepo } from "./repos";
import type { Env, Permission } from "./types";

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

export async function proxyGit(request: Request, env: Env): Promise<Response> {
  const incoming = new URL(request.url);
  const match = incoming.pathname.match(gitPath);
  if (!match) return new Response("Not Found", { status: 404 });

  const [, owner, name, suffix = ""] = match;
  const repo = await findRepo(env, owner, name);
  if (!repo) return new Response("Repository not found", { status: 404 });

  const permission = requiredPermission(request, incoming);
  const principal = await authenticate(request, env);

  if (!(await canAccessRepo(env, repo, principal, permission))) {
    return new Response("Authentication required", {
      status: 401,
      headers: { "WWW-Authenticate": 'Basic realm="git.inds.space"' }
    });
  }

  using artifact = await env.ARTIFACTS.get(repo.artifact_name);
  const info = await artifact.info();
  const token = await artifact.createToken(permission === "write" ? "write" : "read", 300);

  const upstream = new URL(info.remote);
  upstream.pathname = upstream.pathname.replace(/\/$/, "") + suffix;
  upstream.search = incoming.search;

  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.delete("authorization");
  headers.set("authorization", `Bearer ${token.plaintext}`);

  return fetch(upstream, {
    method: request.method,
    headers,
    body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    redirect: "manual"
  });
}
