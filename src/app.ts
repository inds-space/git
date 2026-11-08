import { managePersonalTokens } from "./personal-tokens.ts";
import { handleRepoApi, REPO_API } from "./api.ts";
import { authenticate, currentPrincipal, requireUser } from "./auth.ts";
import { ownerHooks } from "./hooks.ts";
import { fail, json } from "./http.ts";
import { getOwner, lookupUsers, rememberPrincipal, starredRepos } from "./profiles.ts";
import { createRepo, importRepo, listRepos } from "./repos.ts";
import { searchAllCode } from "./search/index.ts";
import type { Env } from "./types.ts";

function methodNotAllowed(allow: string): Response {
  return new Response("Method Not Allowed", { status: 405, headers: { allow } });
}

/** Everything under /api/. Throws Responses for errors. */
export async function handleApi(request: Request, env: Env, exec: ExecutionContext, url: URL): Promise<Response> {
  const path = url.pathname;
  rememberPrincipal(env, exec, await authenticate(request, env, exec));

  if (path === "/api/auth/me" && request.method === "GET") return currentPrincipal(request, env);

  if (path === "/api/auth/git-keys") {
    if (request.method === "GET" || request.method === "POST") return managePersonalTokens(request, env, await requireUser(request, env));
    return methodNotAllowed("GET, POST");
  }
  const gitKey = path.match(/^\/api\/auth\/git-keys\/([^/]+)$/);
  if (gitKey) {
    if (request.method !== "DELETE") return methodNotAllowed("DELETE");
    return managePersonalTokens(request, env, await requireUser(request, env), decodeURIComponent(gitKey[1]));
  }

  if (path === "/api/repos") {
    if (request.method === "GET") return listRepos(request, env);
    if (request.method === "POST") return createRepo(request, env);
    return methodNotAllowed("GET, POST");
  }
  if (path === "/api/repos/import") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    return importRepo(request, env);
  }

  if (path === "/api/search/code" && request.method === "GET") return searchAllCode(request, env);

  if (path === "/api/users" && request.method === "GET") {
    await requireUser(request, env);
    const usernames = (url.searchParams.get("usernames") ?? "").split(",").map((name) => name.trim()).filter(Boolean).slice(0, 50);
    return json({ users: await lookupUsers(request, env, usernames) });
  }

  const owner = path.match(/^\/api\/owners\/([^/]+)(?:\/(starred|hooks)(?:\/([^/]+)(?:\/([^/]+))?)?)?$/);
  if (owner) {
    const [, rawSlug, section, id, sub] = owner;
    const slug = decodeURIComponent(rawSlug);
    if (!section) return request.method === "GET" ? getOwner(request, env, slug) : methodNotAllowed("GET");
    if (section === "starred") return request.method === "GET" ? starredRepos(request, env, slug) : methodNotAllowed("GET");
    return ownerHooks(request, env, slug, id ? decodeURIComponent(id) : undefined, sub);
  }

  const repo = path.match(REPO_API);
  if (repo) return handleRepoApi(request, env, exec, repo);

  throw fail(404, "Not found");
}
