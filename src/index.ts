import { handleRepoApi, REPO_API } from "./api.ts";
import { currentPrincipal, proxyAuthMachine } from "./auth.ts";
import { isGitRequest, proxyGit } from "./git.ts";
import { fail } from "./http.ts";
import { createRepo, forgeOrigin, listRepos } from "./repos.ts";
import type { Env } from "./types.ts";

export { CiGitGateway, CiRunner } from "./ci/runner.ts";
export { CiWorkflow } from "./ci/workflow.ts";

function handleError(error: unknown): Response {
  if (error instanceof Response) return error;
  if (error instanceof URIError) return Response.json({ error: "Malformed URL" }, { status: 400 });
  console.error(error);
  return Response.json({ error: "internal_error" }, { status: 500 });
}

/**
 * Browser sessions ride on a cookie shared across *.inds.space, so state
 * changes must come from the forge's own pages.
 */
function checkOrigin(request: Request, env: Env, url: URL): void {
  if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return;
  if (!request.headers.get("cookie")) return;
  const origin = request.headers.get("origin");
  if (origin !== url.origin && origin !== forgeOrigin(env)) throw fail(403, "Cross-origin request rejected");
}

export default {
  async fetch(request: Request, env: Env, exec: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    try {
      if (isGitRequest(url.pathname)) return await proxyGit(request, env, exec);

      if (request.method === "GET" && url.pathname === "/health") {
        return Response.json({ ok: true, service: "git.inds.space" });
      }

      if (!url.pathname.startsWith("/api/")) {
        // Repository pages whose names look like Git paths (e.g. foo.github.io)
        // reach the Worker first; hand them to the single-page app.
        return env.ASSETS.fetch(new Request(new URL("/", url), request));
      }

      checkOrigin(request, env, url);

      if (request.method === "GET" && url.pathname === "/api/auth/me") {
        return currentPrincipal(request, env);
      }

      if (url.pathname === "/api/auth/git-keys") {
        if (request.method === "GET" || request.method === "POST") {
          return proxyAuthMachine(request, env, "/api/machine/git-keys");
        }
        return new Response("Method Not Allowed", { status: 405 });
      }

      const gitKeyMatch = url.pathname.match(/^\/api\/auth\/git-keys\/([^/]+)$/);
      if (gitKeyMatch && request.method === "DELETE") {
        return proxyAuthMachine(
          request,
          env,
          "/api/machine/git-keys/" + encodeURIComponent(decodeURIComponent(gitKeyMatch[1])),
        );
      }

      if (url.pathname === "/api/repos") {
        if (request.method === "GET") return listRepos(request, env);
        if (request.method === "POST") return createRepo(request, env);
        return new Response("Method Not Allowed", { status: 405 });
      }

      const repoMatch = url.pathname.match(REPO_API);
      if (repoMatch) return await handleRepoApi(request, env, exec, repoMatch);

      return Response.json({ error: "Not found" }, { status: 404 });
    } catch (error) {
      return handleError(error);
    }
  }
} satisfies ExportedHandler<Env>;
