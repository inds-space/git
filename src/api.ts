import { compare, deleteBranch, getBlob, getCommit, getRaw, getTree, listBranches, listCommits } from "./browse.ts";
import { cancelRun, commitStatus, createRun, getJobArtifact, getJobLog, getRun, listRuns, rerun } from "./ci/api.ts";
import { fail } from "./http.ts";
import { createPull, getPull, listPulls, mergePull, pullCommits, pullFiles, pullMergeability, updatePull } from "./pulls.ts";
import { deleteRepo, getRepo, loadRepoContext, updateRepo } from "./repos.ts";
import { deleteSecret, listSecrets, putSecret, setRunner } from "./settings.ts";
import { addComment, createThread, deleteComment, getThread, listThreads, updateComment, updateThread } from "./threads.ts";
import type { Env, RepoContext } from "./types.ts";
import { deleteWikiPage, getWikiPage, listWikiPages, putWikiPage } from "./wiki.ts";

type Handler = (ctx: RepoContext, ...params: string[]) => Promise<Response>;
type Route = [method: string, pattern: string, handler: Handler];

// Patterns are matched against the path after /api/repos/:owner/:name.
// ":x" captures one segment.
const routes: Route[] = [
  ["GET", "", getRepo],
  ["PATCH", "", updateRepo],
  ["DELETE", "", deleteRepo],
  ["PUT", "/settings/runner", setRunner],
  ["GET", "/secrets", listSecrets],
  ["PUT", "/secrets/:name", putSecret],
  ["DELETE", "/secrets/:name", deleteSecret],

  ["GET", "/branches", listBranches],
  ["DELETE", "/branches", deleteBranch],
  ["GET", "/tree", getTree],
  ["GET", "/blob", getBlob],
  ["GET", "/raw", getRaw],
  ["GET", "/commits", listCommits],
  ["GET", "/commits/:sha", getCommit],
  ["GET", "/compare", compare],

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
  ["POST", "/pulls/:n/comments", (ctx, n) => addComment(ctx, "pull", n)],
  ["PATCH", "/pulls/:n/comments/:id", (ctx, n, id) => updateComment(ctx, "pull", n, id)],
  ["DELETE", "/pulls/:n/comments/:id", (ctx, n, id) => deleteComment(ctx, "pull", n, id)],

  ["GET", "/wiki", listWikiPages],
  ["GET", "/wiki/:slug", getWikiPage],
  ["PUT", "/wiki/:slug", putWikiPage],
  ["DELETE", "/wiki/:slug", deleteWikiPage],

  ["GET", "/ci/runs", listRuns],
  ["POST", "/ci/runs", createRun],
  ["GET", "/ci/runs/:id", getRun],
  ["POST", "/ci/runs/:id/cancel", cancelRun],
  ["POST", "/ci/runs/:id/rerun", rerun],
  ["GET", "/ci/runs/:id/jobs/:job/log", getJobLog],
  ["GET", "/ci/runs/:id/jobs/:job/artifact", getJobArtifact],
  ["GET", "/ci/status/:sha", commitStatus],
];

const compiled = routes.map(([method, pattern, handler]) => {
  const source = pattern.split("/").map((part) => (part.startsWith(":") ? "([^/]+)" : part)).join("/");
  return { method, regex: new RegExp(`^${source}$`), handler };
});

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
  return route.handler(ctx, ...params);
}
