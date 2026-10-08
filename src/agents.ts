import { hasPermission, repoPermission } from "./auth.ts";
import { dispatchAgent, findAgent, type AgentTrigger, type CredentialSpec } from "./hooks.ts";
import { cloneUrl, findRepoById, forgeOrigin, repoPath } from "./repos.ts";
import { createWorkspace, WORKSPACE_TOKEN_TTL, workspaceJson, type WorkspaceRow } from "./workspaces.ts";
import type { AuthPrincipal, Env, RepoRow } from "./types.ts";

// Turns forge activity into agent tasks: assigning an issue to an agent,
// @mentioning an agent, requesting its review, or requesting changes on its
// pull request. Each task carries everything needed to start: instructions,
// a clone URL, the branch to push, and a credential limited to that work.

interface IssueLike {
  number: number;
  title: string;
  body: string;
  author_name: string;
}

interface PullLike extends IssueLike {
  base_branch: string;
  head_branch: string;
  head_repo_id: number | null;
  head_sha: string | null;
  workspace_id: string | null;
  agent: string | null;
}

const MENTION = /(?:^|[^A-Za-z0-9_`/])@([a-z0-9][a-z0-9-]{0,38})\b/gi;

export function mentionedNames(text: string): string[] {
  const names = new Set<string>();
  // Ignore mentions inside code spans and fenced blocks.
  const stripped = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`]*`/g, "");
  for (const match of stripped.matchAll(MENTION)) names.add(match[1].toLowerCase());
  return [...names];
}

function apiHints(env: Env, repo: RepoRow): string {
  const base = `${forgeOrigin(env)}/api/repos/${repoPath(repo)}`;
  return [
    "Use the credential as `Authorization: Bearer <token>` (Git: any username, the token as password).",
    `REST API: ${base} (see ${forgeOrigin(env)}/llms.txt). MCP: ${forgeOrigin(env)}/mcp.`,
  ].join("\n");
}

async function issueTask(env: Env, repo: RepoRow, issue: IssueLike, workspace: WorkspaceRow, trigger: AgentTrigger, comment: string | null) {
  const fork = await findRepoById(env, workspace.fork_repo_id!);
  const instructions = [
    `You are working on ${repoPath(repo)}#${issue.number}: ${issue.title}`,
    "",
    trigger === "mentioned" && comment ? `You were mentioned:\n\n${comment}\n` : "",
    `1. Clone ${cloneUrl(env, fork!)} and check out branch \`${workspace.branch}\` (it starts at \`${workspace.base_branch}\`).`,
    "2. Make the change, commit, and push the branch to that clone URL.",
    `3. Open a pull request: POST /api/repos/${repoPath(repo)}/pulls with {"title", "body", "base": "${workspace.base_branch}", "workspace": "${workspace.id}", "context": "<why you made these choices>"}.`,
    `   Mention "Fixes #${issue.number}" in the body so the issue closes when it merges.`,
    `4. Before large edits, GET /api/repos/${repoPath(repo)}/overlaps?paths=a,b to see whether other open work touches the same files.`,
    "",
    apiHints(env, repo),
  ].filter((line) => line !== "").join("\n");
  return {
    kind: "issue",
    trigger,
    instructions,
    issue: { number: issue.number, title: issue.title, body: issue.body, author: issue.author_name, url: `${forgeOrigin(env)}/${repoPath(repo)}/issues/${issue.number}` },
    comment,
    workspace: await workspaceJson(env, workspace),
  };
}

/** Assign or mention an agent on an issue: it gets a fresh workspace for the work. */
export async function dispatchIssue(
  env: Env,
  repo: RepoRow,
  issue: IssueLike,
  agentName: string,
  trigger: "assigned" | "mentioned",
  sender: AuthPrincipal,
  comment: string | null = null
) {
  const agent = await findAgent(env, repo, agentName);
  if (!agent) return null;
  const triggers = JSON.parse(agent.events) as string[];
  if (!triggers.includes(trigger)) return null;
  const { workspace } = await createWorkspace(env, repo, {
    task: `#${issue.number} ${issue.title}`,
    agent: agent.name,
    issueNumber: issue.number,
    createdBy: sender.id,
  });
  const credential: CredentialSpec = {
    repoId: workspace.fork_repo_id!, readRepoId: repo.id, permission: "write", branches: null,
    agent: agent.name!, workspaceId: workspace.id, createdBy: sender.id, ttlSeconds: WORKSPACE_TOKEN_TTL,
  };
  return dispatchAgent(env, agent, repo, trigger, await issueTask(env, repo, issue, workspace, trigger, comment), credential, sender);
}

/**
 * Agent work on an existing pull request. Reviews get read access; fixes get
 * write access to the pull request's head branch only.
 */
export async function dispatchPull(
  env: Env,
  repo: RepoRow,
  pull: PullLike,
  agentName: string,
  trigger: Exclude<AgentTrigger, "assigned">,
  sender: AuthPrincipal | null,
  extra: { comment?: string | null; review?: object | null } = {}
) {
  const agent = await findAgent(env, repo, agentName);
  if (!agent) return null;
  const headRepo = pull.head_repo_id ? await findRepoById(env, pull.head_repo_id) : repo;
  if (!headRepo) return null;
  const fixing = trigger === "mentioned" || trigger === "changes_requested";
  const credential: CredentialSpec = fixing
    ? {
        repoId: headRepo.id, readRepoId: headRepo.id === repo.id ? null : repo.id, permission: "write",
        branches: [pull.head_branch], agent: agent.name!, workspaceId: pull.workspace_id,
        createdBy: sender?.id ?? agent.created_by, ttlSeconds: WORKSPACE_TOKEN_TTL,
      }
    : {
        repoId: repo.id, readRepoId: headRepo.id === repo.id ? null : headRepo.id, permission: "read",
        branches: [], agent: agent.name!, workspaceId: null, createdBy: sender?.id ?? agent.created_by, ttlSeconds: 6 * 3600,
      };

  const prPath = `/api/repos/${repoPath(repo)}/pulls/${pull.number}`;
  const steps = fixing
    ? [
        `Clone ${cloneUrl(env, headRepo)}, check out \`${pull.head_branch}\`, make the requested changes and push to the same branch.`,
        `Reply on the pull request: POST ${prPath}/comments with {"body"}.`,
      ]
    : [
        `Read the change: GET ${prPath}/files (and ${prPath}/commits).`,
        `Submit a review: POST ${prPath}/reviews with {"state": "approved" | "changes_requested" | "commented", "body", "comments": [{"path", "line", "side": "new", "body"}]}.`,
      ];
  const instructions = [
    `Pull request ${repoPath(repo)}#${pull.number}: ${pull.title} (${pull.head_branch} → ${pull.base_branch})`,
    extra.comment ? `\nYou were mentioned:\n\n${extra.comment}\n` : "",
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    "",
    apiHints(env, repo),
  ].filter((line) => line !== "").join("\n");

  return dispatchAgent(env, agent, repo, trigger, {
    kind: "pull_request",
    trigger,
    instructions,
    pull_request: {
      number: pull.number, title: pull.title, body: pull.body, author: pull.author_name,
      base: pull.base_branch, head: pull.head_branch, head_sha: pull.head_sha,
      head_repository: repoPath(headRepo), head_clone_url: cloneUrl(env, headRepo),
      url: `${forgeOrigin(env)}/${repoPath(repo)}/pull/${pull.number}`,
    },
    comment: extra.comment ?? null,
    review: extra.review ?? null,
  }, credential, sender);
}

/**
 * Wake agents @mentioned in an issue or pull request body/comment. Only
 * people with write access can summon agents, so drive-by comments cannot
 * spend agent time or receive credentials.
 */
export async function dispatchMentions(
  env: Env,
  repo: RepoRow,
  sender: AuthPrincipal,
  text: string,
  target: { issue?: IssueLike; pull?: PullLike }
): Promise<void> {
  if (sender.authType === "repo_token") return; // agents do not summon agents
  const names = mentionedNames(text);
  if (!names.length) return;
  if (!hasPermission(repo, await repoPermission(env, repo, sender), "write")) return;
  for (const name of names.slice(0, 5)) {
    if (target.pull) await dispatchPull(env, repo, target.pull, name, "mentioned", sender, { comment: text });
    else if (target.issue) await dispatchIssue(env, repo, target.issue, name, "mentioned", sender, text);
  }
}

/** Agents subscribed to new pull requests (review bots). */
export async function dispatchPullOpened(env: Env, repo: RepoRow, pull: PullLike, sender: AuthPrincipal | null): Promise<void> {
  const rows = await env.DB.prepare(
    `SELECT name FROM hooks WHERE kind = 'agent' AND active = 1 AND events LIKE '%"pull_request_opened"%'
       AND ((scope_type = 'repo' AND scope_id = ?1) OR (scope_type = 'owner' AND scope_id = ?2))`
  ).bind(String(repo.id), repo.owner_id).all<{ name: string }>();
  for (const row of rows.results) {
    if (sender?.agent === row.name) continue; // do not review your own proposal
    await dispatchPull(env, repo, pull, row.name, "pull_request_opened", sender);
  }
}
