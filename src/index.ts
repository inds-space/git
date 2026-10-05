import { isGitRequest, proxyGit } from "./git";
import { createRepo, getRepo, listRepos } from "./repos";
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

      if (url.pathname === "/api/repos") {
        if (request.method === "GET") return listRepos(request, env);
        if (request.method === "POST") return createRepo(request, env);
        return new Response("Method Not Allowed", { status: 405 });
      }

      const repoMatch = url.pathname.match(/^\/api\/repos\/([^/]+)\/([^/]+)$/);
      if (repoMatch && request.method === "GET") {
        return getRepo(request, env, repoMatch[1], repoMatch[2]);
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
