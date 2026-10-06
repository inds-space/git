import { currentPrincipal, isGitRequest as never, proxyAuthMachine } from "./auth";
import { isGitRequest, proxyGit } from "./git";
import { createRepo, getRepo, listRepos } from "./repos";
import { deleteSecret, listSecrets, putSecret, setRunner } from "./settings";
import type { Env } from "./types";

function handleError(error: unknown): Response {
  if (error instanceof Response) return error;
  console.error(error);
  return Response.json({ error: "internal_error" }, { status: 500 });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    try {
      if (isGitRequest(url.pathname)) return proxyGit(request, env);

      if (request.method === "GET" && url.pathname === "/health") {
        return Response.json({ ok: true, service: "git.inds.space" });
      }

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
          "/api/machine/git-keys/" + encodeURIComponent(gitKeyMatch[1]),
        );
      }

      if (url.pathname === "/api/repos") {
        if (request.method === "GET") return listRepos(request, env);
        if (request.method === "POST") return createRepo(request, env);
        return new Response("Method Not Allowed", { status: 405 });
      }

      const repoMatch = url.pathname.match(/^\/api\/repos\/([^/]+)\/([^/]+)$/);
      if (repoMatch && request.method === "GET") {
        return getRepo(request, env, repoMatch[1], repoMatch[2]);
      }

      const runnerMatch = url.pathname.match(/^\/api\/repos\/([^/]+)\/([^/]+)\/settings\/runner$/);
      if (runnerMatch && request.method === "PUT") {
        return setRunner(request, env, runnerMatch[1], runnerMatch[2]);
      }

      const secretsMatch = url.pathname.match(/^\/api\/repos\/([^/]+)\/([^/]+)\/secrets(?:\/([^/]+))?$/);
      if (secretsMatch) {
        const [, owner, name, secretName] = secretsMatch;
        if (!secretName && request.method === "GET") return listSecrets(request, env, owner, name);
        if (secretName && request.method === "PUT") return putSecret(request, env, owner, name, secretName);
        if (secretName && request.method === "DELETE") return deleteSecret(request, env, owner, name, secretName);
        return new Response("Method Not Allowed", { status: 405 });
      }

      return Response.json({
        service: "git.inds.space",
        version: "0.0.1",
        status: "building"
      }, { status: 404 });
    } catch (error) {
      return handleError(error);
    }
  }
} satisfies ExportedHandler<Env>;
