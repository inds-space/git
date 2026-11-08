import { handleApi } from "./app.ts";
import { withDevBindings } from "./dev/artifacts-emulator.ts";
import { isGitRequest, proxyGit } from "./git.ts";
import { retryDeliveries } from "./hooks.ts";
import { fail } from "./http.ts";
import { llmsTxt } from "./llms.ts";
import { handleMcp, protectedResourceMetadata } from "./mcp.ts";
import { forgeOrigin } from "./repos.ts";
import type { Env } from "./types.ts";
import { cleanupWorkspaces } from "./workspaces.ts";

export { IndexWorkflow } from "./search/indexer.ts";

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
  if (!request.headers.get("cookie") && !request.headers.get("cf-access-jwt-assertion")) return;
  const origin = request.headers.get("origin");
  if (origin !== url.origin && origin !== forgeOrigin(env)) throw fail(403, "Cross-origin request rejected");
}

/** Test deployments are private: every request carries the shared gate secret. */
function checkTestGate(request: Request, env: Env): Response | null {
  if (!env.TEST_GATE) return null;
  const header = request.headers.get("x-test-gate");
  const basicUser = (() => {
    const auth = request.headers.get("authorization")?.match(/^Basic\s+(.+)$/i);
    if (!auth) return null;
    try {
      return atob(auth[1]).split(":")[0];
    } catch {
      return null;
    }
  })();
  // Git clients can send the gate as the Basic-auth username.
  if (header === env.TEST_GATE || basicUser === env.TEST_GATE) return null;
  // Git asks anonymously first and only sends credentials after a challenge.
  if (isGitRequest(new URL(request.url).pathname)) {
    return new Response("Authentication required", { status: 401, headers: { "www-authenticate": 'Basic realm="git.inds.space test"' } });
  }
  return new Response("Not Found", { status: 404 });
}

export default {
  async fetch(request: Request, rawEnv: Env, exec: ExecutionContext): Promise<Response> {
    const env = withDevBindings(rawEnv);
    const url = new URL(request.url);
    try {
      const gated = checkTestGate(request, env);
      if (gated) return gated;

      if (url.pathname === "/__access/login") {
        const target = new URL(url.searchParams.get("returnTo") || "/", url.origin);
        return new Response(null,{status:302,headers:{location:target.origin === url.origin ? target.href : url.origin + "/","cache-control":"private, no-store"}});
      }

      if (isGitRequest(url.pathname)) return await proxyGit(request, env, exec);

      if (request.method === "GET" && url.pathname === "/health") {
        return Response.json({ ok: true, service: "git.inds.space" });
      }
      if (url.pathname === "/mcp") return await handleMcp(request, env, exec);
      if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return protectedResourceMetadata(env);
      }
      if (url.pathname === "/llms.txt") {
        return new Response(llmsTxt(forgeOrigin(env)), { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=300" } });
      }

      if (!url.pathname.startsWith("/api/")) {
        // Repository pages whose names look like Git paths (e.g. foo.github.io)
        // reach the Worker first; hand them to the single-page app.
        if (!env.ASSETS) return new Response("Not Found", { status: 404 });
        return env.ASSETS.fetch(new Request(new URL("/", url), request));
      }

      checkOrigin(request, env, url);
      return await handleApi(request, env, exec, url);
    } catch (error) {
      return handleError(error);
    }
  },

  async scheduled(_controller: ScheduledController, rawEnv: Env, exec: ExecutionContext): Promise<void> {
    const env = withDevBindings(rawEnv);
    exec.waitUntil(Promise.allSettled([retryDeliveries(env), cleanupWorkspaces(env)]).then((results) => {
      for (const result of results) if (result.status === "rejected") console.error("scheduled task failed", result.reason);
    }));
  },
} satisfies ExportedHandler<Env>;
