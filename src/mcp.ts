import { handleApi } from "./app.ts";
import { authenticate, displayName, primeAuth } from "./auth.ts";
import { forgeOrigin } from "./repos.ts";
import type { AuthPrincipal, Env } from "./types.ts";

// MCP server (Streamable HTTP, stateless, JSON responses). Every tool is a
// thin wrapper over the REST API, called internally as the same principal, so
// permissions, token limits and events behave exactly as they do over HTTP.
// Sign-in is OAuth through auth.inds.space (scopes git:read / git:write);
// personal access tokens and forge repository tokens work as bearer tokens too.

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const SERVER_INFO = { name: "git.inds.space", title: "IND's Space Git", version: "0.1.0" };

type JsonSchema = Record<string, unknown>;

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  write?: boolean;
  call: (args: Record<string, any>) => ApiCall;
}

interface ApiCall {
  method: string;
  path: string;
  query?: Record<string, unknown>;
  body?: unknown;
}

const str = (description: string): JsonSchema => ({ type: "string", description });
const int = (description: string): JsonSchema => ({ type: "integer", description });
const REPO = str("Repository as owner/name");

function object(properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema {
  return { type: "object", properties, required, additionalProperties: false };
}

function repoBase(args: Record<string, any>): string {
  const repo = String(args.repo ?? "");
  const [owner, name, extra] = repo.split("/");
  if (!owner || !name || extra !== undefined) throw new ToolError("repo must look like owner/name");
  return `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

class ToolError extends Error {}

const FILE_CHANGE = object({
  path: str("File path"),
  content: str("New file content (omit when deleting)"),
  encoding: { type: "string", enum: ["utf-8", "base64"], description: "Encoding of content (default utf-8)" },
  delete: { type: "boolean", description: "Delete this file" },
  executable: { type: "boolean", description: "Set or clear the executable bit" },
}, ["path"]);

const TOOLS: Tool[] = [
  {
    name: "whoami", title: "Who am I", description: "The signed-in identity, its token limits, and whether it can write.",
    inputSchema: object({}), call: () => ({ method: "GET", path: "/api/auth/me" }),
  },
  {
    name: "search_repositories", title: "Search repositories", description: "Find repositories you can read by name or description.",
    inputSchema: object({ query: str("Text to match"), sort: { type: "string", enum: ["updated", "stars"] } }),
    call: (a) => ({ method: "GET", path: "/api/repos", query: { q: a.query, sort: a.sort } }),
  },
  {
    name: "get_repository", title: "Get repository", description: "Repository details: default branch, clone URL, visibility, your permission.",
    inputSchema: object({ repo: REPO }, ["repo"]), call: (a) => ({ method: "GET", path: repoBase(a) }),
  },
  {
    name: "list_files", title: "List files", description: "List a directory at a branch, tag or commit.",
    inputSchema: object({ repo: REPO, path: str("Directory path (default root)"), ref: str("Branch, tag or commit (default: default branch)") }, ["repo"]),
    call: (a) => ({ method: "GET", path: `${repoBase(a)}/tree`, query: { path: a.path, ref: a.ref } }),
  },
  {
    name: "read_file", title: "Read file", description: "Read a file's text at a branch, tag or commit (up to 1 MiB).",
    inputSchema: object({ repo: REPO, path: str("File path"), ref: str("Branch, tag or commit") }, ["repo", "path"]),
    call: (a) => ({ method: "GET", path: `${repoBase(a)}/blob`, query: { path: a.path, ref: a.ref } }),
  },
  {
    name: "search_code", title: "Search code (exact)", description: "Exact substring search over default branches (every term must appear, 3+ characters each). Omit repo to search everything you can read.",
    inputSchema: object({ query: str("Search terms; quote phrases"), repo: REPO, path: str("Limit to a directory prefix"), extension: str("Limit to a file extension, e.g. ts") }, ["query"]),
    call: (a) => ({ method: "GET", path: a.repo ? `${repoBase(a)}/search/code` : "/api/search/code", query: { q: a.query, path: a.path, extension: a.extension } }),
  },
  {
    name: "semantic_search", title: "Search code (semantic)", description: "Find code by meaning (\"where are webhooks signed?\"). Returns ranked snippets with line ranges from the default branch.",
    inputSchema: object({ repo: REPO, query: str("Natural-language question or description"), limit: int("Results, 1-20 (default 10)") }, ["repo", "query"]),
    call: (a) => ({ method: "GET", path: `${repoBase(a)}/search/semantic`, query: { q: a.query, limit: a.limit } }),
  },
  {
    name: "file_history", title: "File history", description: "Commits that changed a file, newest first, following renames. Pass next.cursor/cursorPath to continue.",
    inputSchema: object({ repo: REPO, path: str("File path"), ref: str("Start at this ref"), cursor: str("Continue from"), cursorPath: str("Path at the cursor") }, ["repo", "path"]),
    call: (a) => ({ method: "GET", path: `${repoBase(a)}/history`, query: { path: a.path, ref: a.ref, cursor: a.cursor, cursorPath: a.cursorPath } }),
  },
  {
    name: "blame", title: "Blame", description: "Which commit last changed each line of a file.",
    inputSchema: object({ repo: REPO, path: str("File path"), ref: str("Branch, tag or commit") }, ["repo", "path"]),
    call: (a) => ({ method: "GET", path: `${repoBase(a)}/blame`, query: { path: a.path, ref: a.ref } }),
  },
  {
    name: "list_branches", title: "List branches", description: "Branches with their tip commits, and tags.",
    inputSchema: object({ repo: REPO }, ["repo"]), call: (a) => ({ method: "GET", path: `${repoBase(a)}/branches` }),
  },
  {
    name: "list_commits", title: "List commits", description: "Commit log of a branch, tag or commit.",
    inputSchema: object({ repo: REPO, ref: str("Branch, tag or commit"), page: int("Page, from 1") }, ["repo"]),
    call: (a) => ({ method: "GET", path: `${repoBase(a)}/commits`, query: { ref: a.ref, page: a.page } }),
  },
  {
    name: "get_commit", title: "Get commit", description: "A commit with its diff.",
    inputSchema: object({ repo: REPO, sha: str("Full commit id") }, ["repo", "sha"]),
    call: (a) => ({ method: "GET", path: `${repoBase(a)}/commits/${encodeURIComponent(a.sha)}` }),
  },
  {
    name: "compare", title: "Compare", description: "Commits and diff between two refs (base...head).",
    inputSchema: object({ repo: REPO, base: str("Base ref"), head: str("Head ref") }, ["repo", "base", "head"]),
    call: (a) => ({ method: "GET", path: `${repoBase(a)}/compare`, query: { base: a.base, head: a.head } }),
  },
  {
    name: "check_overlaps", title: "Check overlapping work", description: "Before editing, see which open pull requests and agent workspaces already change these files or directories (end directories with /).",
    inputSchema: object({ repo: REPO, paths: { type: "array", items: { type: "string" }, description: "Files or directories" }, exclude: str("Your own workspace id or #PR to ignore") }, ["repo"]),
    call: (a) => ({ method: "GET", path: `${repoBase(a)}/overlaps`, query: { paths: Array.isArray(a.paths) ? a.paths.join(",") : undefined, exclude: a.exclude } }),
  },
  {
    name: "create_branch", title: "Create branch", description: "Create a branch from a branch, tag or commit.", write: true,
    inputSchema: object({ repo: REPO, name: str("New branch name"), from: str("Start point (default: default branch)") }, ["repo", "name"]),
    call: (a) => ({ method: "POST", path: `${repoBase(a)}/branches`, body: { name: a.name, from: a.from } }),
  },
  {
    name: "commit_files", title: "Commit files", description: "Commit file changes to a branch without cloning. Use startFrom to create the branch; pass expectedHeadSha to avoid overwriting concurrent work.", write: true,
    inputSchema: object({
      repo: REPO, branch: str("Branch to commit to"), message: str("Commit message"),
      changes: { type: "array", items: FILE_CHANGE, description: "Files to write or delete" },
      startFrom: str("Create the branch from this ref if it does not exist"), expectedHeadSha: str("Fail if the branch tip is not this commit"),
    }, ["repo", "branch", "message", "changes"]),
    call: (a) => ({ method: "POST", path: `${repoBase(a)}/commits`, body: { branch: a.branch, message: a.message, changes: a.changes, startFrom: a.startFrom, expectedHeadSha: a.expectedHeadSha } }),
  },
  {
    name: "list_issues", title: "List issues", description: "Issues of a repository.",
    inputSchema: object({ repo: REPO, state: { type: "string", enum: ["open", "closed", "all"] }, q: str("Text filter"), page: int("Page") }, ["repo"]),
    call: (a) => ({ method: "GET", path: `${repoBase(a)}/issues`, query: { state: a.state, q: a.q, page: a.page } }),
  },
  {
    name: "get_issue", title: "Get issue", description: "An issue with its comments.",
    inputSchema: object({ repo: REPO, number: int("Issue number") }, ["repo", "number"]),
    call: (a) => ({ method: "GET", path: `${repoBase(a)}/issues/${Number(a.number)}` }),
  },
  {
    name: "create_issue", title: "Create issue", description: "Open an issue. @mention an agent to dispatch it.", write: true,
    inputSchema: object({ repo: REPO, title: str("Title"), body: str("Markdown body") }, ["repo", "title"]),
    call: (a) => ({ method: "POST", path: `${repoBase(a)}/issues`, body: { title: a.title, body: a.body } }),
  },
  {
    name: "update_issue", title: "Update issue", description: "Edit, close/reopen, or assign an issue to an agent (which starts the agent on it).", write: true,
    inputSchema: object({ repo: REPO, number: int("Issue number"), title: str("Title"), body: str("Body"), state: { type: "string", enum: ["open", "closed"] }, assignedAgent: str("Agent name, or empty to unassign") }, ["repo", "number"]),
    call: (a) => ({ method: "PATCH", path: `${repoBase(a)}/issues/${Number(a.number)}`, body: { title: a.title, body: a.body, state: a.state, assignedAgent: a.assignedAgent } }),
  },
  {
    name: "comment_issue", title: "Comment on issue", description: "Add a comment to an issue.", write: true,
    inputSchema: object({ repo: REPO, number: int("Issue number"), body: str("Markdown") }, ["repo", "number", "body"]),
    call: (a) => ({ method: "POST", path: `${repoBase(a)}/issues/${Number(a.number)}/comments`, body: { body: a.body } }),
  },
  {
    name: "list_pull_requests", title: "List pull requests", description: "Pull requests of a repository.",
    inputSchema: object({ repo: REPO, state: { type: "string", enum: ["open", "closed", "merged", "all"] }, page: int("Page") }, ["repo"]),
    call: (a) => ({ method: "GET", path: `${repoBase(a)}/pulls`, query: { state: a.state, page: a.page } }),
  },
  {
    name: "get_pull_request", title: "Get pull request", description: "A pull request with comments, line comments and reviews.",
    inputSchema: object({ repo: REPO, number: int("Pull request number") }, ["repo", "number"]),
    call: (a) => ({ method: "GET", path: `${repoBase(a)}/pulls/${Number(a.number)}` }),
  },
  {
    name: "pull_request_diff", title: "Pull request diff", description: "Changed files and patches of a pull request.",
    inputSchema: object({ repo: REPO, number: int("Pull request number") }, ["repo", "number"]),
    call: (a) => ({ method: "GET", path: `${repoBase(a)}/pulls/${Number(a.number)}/files` }),
  },
  {
    name: "create_pull_request", title: "Create pull request", description: "Propose changes. From a workspace pass workspace; from a fork pass headRepo. Explain your reasoning in context.", write: true,
    inputSchema: object({
      repo: REPO, title: str("Title"), body: str("Description; 'Fixes #N' closes issue N on merge"), base: str("Target branch"),
      head: str("Source branch"), headRepo: str("Fork as owner/name"), workspace: str("Workspace id"), draft: { type: "boolean" },
      context: str("Why the change was made this way (shown to reviewers)"), sessionUrl: str("Link to the agent session"),
    }, ["repo", "title"]),
    call: (a) => ({ method: "POST", path: `${repoBase(a)}/pulls`, body: { title: a.title, body: a.body, base: a.base, head: a.head, headRepo: a.headRepo, workspace: a.workspace, draft: a.draft, context: a.context, sessionUrl: a.sessionUrl } }),
  },
  {
    name: "review_pull_request", title: "Review pull request", description: "Approve, request changes, or comment, optionally with line comments.", write: true,
    inputSchema: object({
      repo: REPO, number: int("Pull request number"), state: { type: "string", enum: ["approved", "changes_requested", "commented"] }, body: str("Summary"),
      comments: { type: "array", items: object({ path: str("File"), line: int("Line number"), side: { type: "string", enum: ["new", "old"] }, body: str("Comment") }, ["path", "line", "body"]) },
    }, ["repo", "number", "state"]),
    call: (a) => ({ method: "POST", path: `${repoBase(a)}/pulls/${Number(a.number)}/reviews`, body: { state: a.state, body: a.body, comments: a.comments } }),
  },
  {
    name: "comment_pull_request", title: "Comment on pull request", description: "General comment, a comment on a line (path+line), or a reply (inReplyTo).", write: true,
    inputSchema: object({ repo: REPO, number: int("Pull request number"), body: str("Markdown"), path: str("File"), line: int("Line"), side: { type: "string", enum: ["new", "old"] }, inReplyTo: int("Comment id to reply to") }, ["repo", "number", "body"]),
    call: (a) => ({ method: "POST", path: `${repoBase(a)}/pulls/${Number(a.number)}/comments`, body: { body: a.body, path: a.path, line: a.line, side: a.side, inReplyTo: a.inReplyTo } }),
  },
  {
    name: "merge_pull_request", title: "Merge pull request", description: "Merge with merge, squash or rebase. Pass expectedHeadSha to merge only what you reviewed.", write: true,
    inputSchema: object({ repo: REPO, number: int("Pull request number"), method: { type: "string", enum: ["merge", "squash", "rebase"] }, expectedHeadSha: str("Head commit you reviewed"), deleteBranch: { type: "boolean" } }, ["repo", "number"]),
    call: (a) => ({ method: "POST", path: `${repoBase(a)}/pulls/${Number(a.number)}/merge`, body: { method: a.method, expectedHeadSha: a.expectedHeadSha, deleteBranch: a.deleteBranch } }),
  },
  {
    name: "create_workspace", title: "Create workspace", description: "A private fork and branch for one task, with a 24h Git token. Work there, then open a pull request with the workspace id.", write: true,
    inputSchema: object({ repo: REPO, task: str("What you are going to do"), base: str("Base branch"), issue: int("Issue this works on") }, ["repo", "task"]),
    call: (a) => ({ method: "POST", path: `${repoBase(a)}/workspaces`, body: { task: a.task, base: a.base, issue: a.issue } }),
  },
  {
    name: "list_workspaces", title: "List workspaces", description: "Active agent workspaces of a repository.",
    inputSchema: object({ repo: REPO }, ["repo"]), call: (a) => ({ method: "GET", path: `${repoBase(a)}/workspaces` }),
  },
  {
    name: "list_agents", title: "List agents", description: "Agents that can be assigned or @mentioned in a repository.",
    inputSchema: object({ repo: REPO }, ["repo"]), call: (a) => ({ method: "GET", path: `${repoBase(a)}/agents` }),
  },
  {
    name: "list_releases", title: "List releases", description: "Releases with their assets.",
    inputSchema: object({ repo: REPO }, ["repo"]), call: (a) => ({ method: "GET", path: `${repoBase(a)}/releases` }),
  },
  {
    name: "create_release", title: "Create release", description: "Publish a release; creates the tag at target if needed.", write: true,
    inputSchema: object({ repo: REPO, tag: str("Tag"), target: str("Branch or commit for a new tag"), name: str("Title"), body: str("Release notes"), draft: { type: "boolean" }, prerelease: { type: "boolean" } }, ["repo", "tag"]),
    call: (a) => ({ method: "POST", path: `${repoBase(a)}/releases`, body: { tag: a.tag, target: a.target, name: a.name, body: a.body, draft: a.draft, prerelease: a.prerelease } }),
  },
];

const byName = new Map(TOOLS.map((tool) => [tool.name, tool]));

interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, any>;
}

function rpcResult(id: RpcRequest["id"], result: unknown) {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function rpcError(id: RpcRequest["id"], code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

export function protectedResourceMetadata(env: Env): Response {
  const authOrigin = (env.AUTH_ORIGIN || "https://auth.inds.space").replace(/\/$/, "");
  return Response.json({
    resource: `${forgeOrigin(env)}/mcp`,
    authorization_servers: [`${authOrigin}/api/auth`],
    scopes_supported: ["git:read", "git:write"],
    bearer_methods_supported: ["header"],
    resource_name: "IND's Space Git",
    resource_documentation: `${forgeOrigin(env)}/llms.txt`,
  }, { headers: { "cache-control": "public, max-age=3600", "access-control-allow-origin": "*" } });
}

function unauthorized(env: Env, error = "Sign in with auth.inds.space or send a personal access token"): Response {
  return Response.json({ error }, {
    status: 401,
    headers: {
      "www-authenticate": `Bearer resource_metadata="${forgeOrigin(env)}/.well-known/oauth-protected-resource/mcp", scope="git:read git:write"`,
    },
  });
}

async function callTool(request: Request, env: Env, exec: ExecutionContext, principal: AuthPrincipal, name: string, args: Record<string, any>) {
  const tool = byName.get(name);
  if (!tool) return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  let call: ApiCall;
  try {
    call = tool.call(args ?? {});
  } catch (error) {
    if (error instanceof ToolError) return { content: [{ type: "text", text: error.message }], isError: true };
    throw error;
  }

  const url = new URL(call.path, request.url);
  for (const [key, value] of Object.entries(call.query ?? {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  const headers = new Headers({ accept: "application/json" });
  const authorization = request.headers.get("authorization");
  if (authorization) headers.set("authorization", authorization);
  let body: string | undefined;
  if (call.body !== undefined) {
    body = JSON.stringify(call.body, (_, value) => (value === undefined ? undefined : value));
    headers.set("content-type", "application/json");
  }
  const internal = new Request(url, { method: call.method, headers, body });
  primeAuth(internal, principal);

  let response: Response;
  try {
    response = await handleApi(internal, env, exec, url);
  } catch (error) {
    if (!(error instanceof Response)) throw error;
    response = error;
  }
  const text = response.status === 204 ? "{\"ok\":true}" : await response.text();
  let structured: unknown = undefined;
  try {
    structured = JSON.parse(text);
  } catch {
    // Non-JSON bodies are returned as text.
  }
  return {
    content: [{ type: "text", text: structured === undefined ? text : JSON.stringify(structured, null, 1) }],
    ...(structured && typeof structured === "object" && !Array.isArray(structured) ? { structuredContent: structured } : {}),
    isError: response.status >= 400,
  };
}

async function dispatch(message: RpcRequest, request: Request, env: Env, exec: ExecutionContext, principal: AuthPrincipal) {
  switch (message.method) {
    case "initialize": {
      const requested = String(message.params?.protocolVersion ?? "");
      return rpcResult(message.id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: [
          `Git hosting at ${forgeOrigin(env)}, signed in as ${displayName(principal)}.`,
          "Explore with search_code / semantic_search / read_file. To change code: create_workspace (or create_branch),",
          "check_overlaps before large edits, commit_files or push with Git, then create_pull_request with context.",
        ].join(" "),
      });
    }
    case "ping":
      return rpcResult(message.id, {});
    case "tools/list":
      return rpcResult(message.id, {
        tools: TOOLS.map((tool) => ({
          name: tool.name,
          title: tool.title,
          description: tool.description,
          inputSchema: tool.inputSchema,
          annotations: { readOnlyHint: !tool.write, openWorldHint: false },
        })),
      });
    case "tools/call":
      return rpcResult(message.id, await callTool(request, env, exec, principal, String(message.params?.name ?? ""), message.params?.arguments ?? {}));
    case "resources/list":
      return rpcResult(message.id, { resources: [] });
    case "prompts/list":
      return rpcResult(message.id, { prompts: [] });
    default:
      return rpcError(message.id, -32601, `Method not found: ${message.method}`);
  }
}

export async function handleMcp(request: Request, env: Env, exec: ExecutionContext): Promise<Response> {
  if (request.method === "GET" || request.method === "DELETE") {
    // Stateless server: no server-initiated stream, no sessions to end.
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  }
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });

  const principal = await authenticate(request, env, exec);
  if (!principal) return unauthorized(env);
  if (request.headers.get("cookie") && !request.headers.get("authorization")) return unauthorized(env, "Use a bearer token, not a browser session");

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json(rpcError(null, -32700, "Parse error"), { status: 400 });
  }
  const batch = Array.isArray(payload);
  const messages = (batch ? payload : [payload]) as RpcRequest[];
  if (!messages.length || messages.length > 20) return Response.json(rpcError(null, -32600, "Invalid request"), { status: 400 });

  const replies = [];
  for (const message of messages) {
    if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      replies.push(rpcError(message?.id ?? null, -32600, "Invalid request"));
      continue;
    }
    // Notifications get no reply.
    if (message.id === undefined) continue;
    try {
      replies.push(await dispatch(message, request, env, exec, principal));
    } catch (error) {
      console.error("mcp call failed", message.method, error);
      replies.push(rpcError(message.id, -32603, "Internal error"));
    }
  }
  if (!replies.length) return new Response(null, { status: 202 });
  return Response.json(batch ? replies : replies[0], { headers: { "cache-control": "no-store" } });
}
