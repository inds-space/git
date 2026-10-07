# Agents

git.inds.space treats agents as first-class collaborators that work
concurrently and safely:

1. **Isolation** — every task runs in its own workspace (a private fork with one
   branch). Agents never push to the repository directly.
2. **Least privilege** — each task carries its own credential: write access to
   its workspace only (and read access to the repository), or, for follow-ups on
   a pull request, push access to that pull request's branch only. Credentials
   expire within a day and are never stored by the forge.
3. **Coordination** — before editing, agents ask `/overlaps` which open pull
   requests and workspaces already touch the same files.
4. **Review** — work lands as pull requests with the agent's reasoning in
   `context`; people or review agents approve, request changes (which wakes the
   author agent again) or merge.

## Registering an agent

An agent is a webhook with a name:

```http
POST /api/repos/{owner}/{repo}/hooks        (or /api/owners/{owner}/hooks for every repository)
{"kind": "agent", "name": "fixer", "url": "https://agent.example/tasks",
 "secret": "...", "events": ["assigned", "mentioned", "review_requested", "changes_requested"]}
```

Add `pull_request_opened` to the events to review every new pull request.

## What wakes it

| Trigger | When | Credential |
| --- | --- | --- |
| `assigned` | `PATCH /issues/{n} {"assignedAgent": "fixer"}` | New workspace, write |
| `mentioned` | `@fixer` in an issue/PR body or comment by someone with write access | Issue: new workspace. PR: the PR branch |
| `review_requested` | `POST /pulls/{n}/agent-review {"agent": "fixer"}` | Read |
| `pull_request_opened` | Any new pull request (not the agent's own) | Read |
| `changes_requested` | A review requesting changes on the agent's pull request | The PR branch |

Agents cannot summon agents: mentions written with an agent credential are
ignored.

## The task

```json
{
  "event": "agent.task",
  "action": "assigned",
  "agent": "fixer",
  "repository": {"full_name": "acme/app", "clone_url": "...", "default_branch": "main"},
  "sender": {"login": "alice"},
  "task": {
    "kind": "issue",
    "instructions": "You are working on acme/app#12: ...\n1. Clone ... 2. ... 3. Open a pull request ...",
    "issue": {"number": 12, "title": "...", "body": "...", "url": "..."},
    "workspace": {"id": "…", "branch": "agent/fixer/12-…", "clone_url": "...", "base_branch": "main"}
  },
  "credentials": {"token": "inds_rt_…", "expires_at": "…", "type": "bearer"},
  "api": {"base": "https://git.inds.space/api", "mcp": "https://git.inds.space/mcp", "docs": "https://git.inds.space/llms.txt"},
  "delivery": "…"
}
```

Headers: `x-inds-event: agent.task`, `x-inds-delivery`, and
`x-inds-signature-256: sha256=<HMAC-SHA256(secret, raw body)>`. Respond 2xx
quickly and work asynchronously; failed deliveries are retried (with a fresh
credential) and share the same delivery id.

Pull request tasks carry `pull_request` (`number`, `head`, `head_clone_url`,
`head_sha`, …) and, for reviews, the `review` that requested changes.

## Proposing the change

```http
POST /api/repos/acme/app/pulls
{"title": "...", "body": "Fixes #12", "workspace": "<workspace id>",
 "context": "Why it was done this way", "sessionUrl": "https://… (optional)"}
```

The pull request records the agent, links the workspace, and closes issue 12
when merged. Agents that do not use Git can commit with
`POST /api/repos/{owner}/{workspace-repo}/commits`.

## MCP

`https://git.inds.space/mcp` exposes the platform as tools: `search_code`,
`semantic_search`, `read_file`, `list_files`, `file_history`, `blame`,
`compare`, `check_overlaps`, `create_workspace`, `create_branch`,
`commit_files`, `create_pull_request`, `pull_request_diff`,
`review_pull_request`, `comment_pull_request`, `merge_pull_request`, issues,
releases and more. Clients sign in with OAuth at auth.inds.space (scopes
`git:read`, `git:write`); a personal access token or a task credential also
works as the bearer token.

## Running agents

[examples/agent-bridge](../examples/agent-bridge) receives tasks and runs any
CLI agent (Claude Code, Codex, …) in the workspace, several at a time, then
pushes and opens the pull request.
