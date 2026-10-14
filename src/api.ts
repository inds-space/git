import { createDeployKey, deleteCollaborator, deleteDeployKey, listCollaborators, listDeployKeys, putCollaborator } from "./access.ts";
import {
  compare, createBranch, createCommit, deleteBranch, deleteContents, getArchive, getBlame, getBlob, getCommit,
  getFileHistory, getRaw, getTree, listBranches, listCommits, putContents,
} from "./browse.ts";
import {
  createRepoHook, deleteRepoHook, listAgents, listRepoHooks, pingRepoHook, repoHookDeliveries, updateRepoHook,
} from "./hooks.ts";
import { fail } from "./http.ts";
import { importMirror } from "./mirror.ts";
import { getOverlaps } from "./overlaps.ts";
import { star, stargazers, starStatus, unstar } from "./profiles.ts";
import {
  addPullComment, createPull, createReview, getPull, listPulls, mergePull, pullCommits, pullFiles, pullMergeability,
  requestAgentReview, updatePull,
} from "./pulls.ts";
import {
  createRelease, deleteAsset, deleteRelease, downloadAsset, getRelease, getReleaseByTag, latestRelease, listReleases,
  updateRelease, uploadAsset,
} from "./releases.ts";
import { deleteRepo, forkRepo, getRepo, listForks, loadRepoContext, updateRepo } from "./repos.ts";
import { indexStatus, reindex, searchRepoCode, searchRepoSemantic } from "./search/index.ts";
import { addComment, createThread, deleteComment, getThread, listThreads, updateComment, updateThread } from "./threads.ts";
import type { Env, RepoContext } from "./types.ts";
import { deleteWikiPage, getWikiPage, listWikiPages, putWikiPage } from "./wiki.ts";
import { closeWorkspace, createWorkspaceRoute, getWorkspace, listWorkspaces, workspaceToken } from "./workspaces.ts";

type Handler = (ctx: RepoContext, ...params: string[]) => Promise<Response>;
type Route = [method: string, pattern: string, handler: Handler];

// Patterns are matched against the path after /api/repos/:owner/:name.
// ":x" captures one segment; earlier routes win when several match.
const routes: Route[] = [
  ["GET", "", getRepo],
  ["PATCH", "", updateRepo],
  ["DELETE", "", deleteRepo],
  ["GET", "/forks", listForks],
  ["POST", "/forks", forkRepo],
  ["GET", "/star", starStatus],
  ["PUT", "/star", star],
  ["DELETE", "/star", unstar],
  ["GET", "/stargazers", stargazers],

  ["GET", "/collaborators", listCollaborators],
  ["PUT", "/collaborators/:username", putCollaborator],
  ["DELETE", "/collaborators/:username", deleteCollaborator],
  ["GET", "/keys", listDeployKeys],
  ["POST", "/keys", createDeployKey],
  ["DELETE", "/keys/:id", deleteDeployKey],
  ["GET", "/hooks", listRepoHooks],
  ["POST", "/hooks", createRepoHook],
  ["PATCH", "/hooks/:id", updateRepoHook],
  ["DELETE", "/hooks/:id", deleteRepoHook],
  ["GET", "/hooks/:id/deliveries", repoHookDeliveries],
  ["POST", "/hooks/:id/ping", pingRepoHook],

  ["GET", "/agents", listAgents],
  ["GET", "/workspaces", listWorkspaces],
  ["POST", "/workspaces", createWorkspaceRoute],
  ["GET", "/workspaces/:id", getWorkspace],
  ["POST", "/workspaces/:id/token", workspaceToken],
  ["POST", "/workspaces/:id/close", closeWorkspace],
  ["GET", "/overlaps", getOverlaps],

  ["GET", "/branches", listBranches],
  ["POST", "/branches", createBranch],
  ["DELETE", "/branches", deleteBranch],
  ["GET", "/tree", getTree],
  ["GET", "/blob", getBlob],
  ["GET", "/raw", getRaw],
  ["GET", "/history", getFileHistory],
  ["GET", "/blame", getBlame],
  ["GET", "/archive", getArchive],
  ["PUT", "/contents", putContents],
  ["DELETE", "/contents", deleteContents],
  ["GET", "/commits", listCommits],
  ["POST", "/commits", createCommit],
  ["GET", "/commits/:sha", getCommit],
  ["GET", "/compare", compare],

  ["GET", "/search/code", searchRepoCode],
  ["GET", "/search/semantic", searchRepoSemantic],
  ["GET", "/search/status", indexStatus],
  ["POST", "/search/reindex", reindex],

  ["GET", "/issues", (ctx) => listThreads(ctx, "issue", ["open", "closed"])],
  ["POST", "/issues", (ctx) => createThread(ctx, "issue")],
  ["GET", "/issues/:n", (ctx, n) => getThread(ctx, "issue", n)],
  ["PATCH", "/issues/:n", (ctx, n) => updateThread(ctx, "issue", n)],
  ["POST", "/issues/:n/comments", (ctx, n) => addComment(ctx, "issue", n)],
  ["PATCH", "/issues/:n/comments/:id", (ctx, n, id) => updateComment(ctx, "issue", n, id)],
  ["DELETE", "/issues/:n/comments/:id", (ctx, n, id) => deleteComment(ctx, "issue", n, id)],

  ["GET", "/discussions", (ctx) => listThreads(ctx, "discussion", ["open", "closed"])],
  ["POST", "/discussions", (ctx) => createThread(ctx, "discussion")],
  ["GET", "/discussions/:n", (ctx, n) => getThread(ctx, "discussion", n)],
  ["PATCH", "/discussions/:n", (ctx, n) => updateThread(ctx, "discussion", n)],
  ["POST", "/discussions/:n/comments", (ctx, n) => addComment(ctx, "discussion", n)],
  ["PATCH", "/discussions/:n/comments/:id", (ctx, n, id) => updateComment(ctx, "discussion", n, id)],
  ["DELETE", "/discussions/:n/comments/:id", (ctx, n, id) => deleteComment(ctx, "discussion", n, id)],

  ["GET", "/pulls", listPulls],
  ["POST", "/pulls", createPull],
  ["GET", "/pulls/:n", getPull],
  ["PATCH", "/pulls/:n", updatePull],
  ["GET", "/pulls/:n/files", pullFiles],
  ["GET", "/pulls/:n/commits", pullCommits],
  ["GET", "/pulls/:n/mergeability", pullMergeability],
  ["POST", "/pulls/:n/merge", mergePull],
  ["POST", "/pulls/:n/reviews", createReview],
  ["POST", "/pulls/:n/agent-review", requestAgentReview],
  ["POST", "/pulls/:n/comments", addPullComment],
  ["PATCH", "/pulls/:n/comments/:id", (ctx, n, id) => updateComment(ctx, "pull", n, id)],
  ["DELETE", "/pulls/:n/comments/:id", (ctx, n, id) => deleteComment(ctx, "pull", n, id)],

  ["GET", "/releases", listReleases],
  ["POST", "/releases", createRelease],
  ["GET", "/releases/latest", latestRelease],
  ["GET", "/releases/tags/:tag", getReleaseByTag],
  ["GET", "/releases/:id", getRelease],
  ["PATCH", "/releases/:id", updateRelease],
  ["DELETE", "/releases/:id", deleteRelease],
  ["GET", "/releases/:id/assets/:name", downloadAsset],
  ["PUT", "/releases/:id/assets/:name", uploadAsset],
  ["DELETE", "/releases/:id/assets/:name", deleteAsset],

  ["POST", "/mirror", importMirror],

  ["GET", "/wiki", listWikiPages],
  ["GET", "/wiki/:slug", getWikiPage],
  ["PUT", "/wiki/:slug", putWikiPage],
  ["DELETE", "/wiki/:slug", deleteWikiPage],
];

const compiled = routes.map(([method, pattern, handler]) => {
  const source = pattern.split("/").map((part) => (part.startsWith(":") ? "([^/]+)" : part)).join("/");
  return { method, regex: new RegExp(`^${source}$`), handler };
});

const MIRROR_OWNED = /^\/(?:issues|discussions|pulls|pulls\/[^/]+\/merge)$/;

export const REPO_API = /^\/api\/repos\/([^/]+)\/([^/]+)(\/.*)?$/;

export async function handleRepoApi(request: Request, env: Env, exec: ExecutionContext, match: RegExpMatchArray): Promise<Response> {
  const [, owner, name, rest = ""] = match;
  const method = request.method === "HEAD" ? "GET" : request.method;
  const candidates = compiled.filter((route) => route.regex.test(rest));
  if (!candidates.length) throw fail(404, "Not found");
  const route = candidates.find((candidate) => candidate.method === method);
  if (!route) {
    throw new Response("Method Not Allowed", {
      status: 405,
      headers: { allow: [...new Set(candidates.map((candidate) => candidate.method))].join(", ") },
    });
  }

  const params = rest.match(route.regex)!.slice(1).map((value) => decodeURIComponent(value));
  const ctx = await loadRepoContext(request, env, exec, decodeURIComponent(owner), decodeURIComponent(name));
  // A mirror's numbers and merges belong to its source.
  if (ctx.repo.mirror_of && method === "POST" && MIRROR_OWNED.test(rest)) {
    throw fail(409, `This repository mirrors ${ctx.repo.mirror_of}; open issues, pull requests and discussions there`);
  }
  return route.handler(ctx, ...params);
}
