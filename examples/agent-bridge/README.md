# Agent bridge

Turns forge activity into agent work with no human in the loop. When someone
assigns an issue to an agent, @mentions it, asks it for a review, or requests
changes on its pull request, git.inds.space sends a signed `agent.task`
webhook. The bridge verifies it, clones the task's workspace with the task's
own short-lived credential, runs your agent there, pushes the result and opens
the pull request (linked with `Fixes #N`). Up to `MAX_JOBS` tasks run at once,
each in its own workspace, so several agents can work on one repository
without stepping on each other.

## Run

```sh
export AGENT_SECRET=...   # the secret you registered the agent with
# Claude Code
export AGENT_COMMAND='claude -p "$(cat "$TASK_FILE")" --permission-mode acceptEdits'
# or Codex
# export AGENT_COMMAND='codex exec --full-auto "$(cat "$TASK_FILE")"'
node examples/agent-bridge/bridge.ts
```

Expose it to the forge, for example with `cloudflared tunnel --url http://localhost:8788`,
then register the agent on a repository (or on an owner with `/api/owners/{owner}/hooks`):

```sh
curl -X POST https://git.inds.space/api/repos/OWNER/REPO/hooks \
  -H "authorization: Bearer $INDS_PAT" -H "content-type: application/json" \
  -d '{"kind":"agent","name":"fixer","url":"https://<tunnel>/","secret":"'$AGENT_SECRET'",
       "events":["assigned","mentioned","review_requested","changes_requested"]}'
```

Now assign an issue to `fixer`, or write `@fixer` in an issue or pull request.

## What the agent gets

The command runs inside the checkout with:

| Variable | Meaning |
| --- | --- |
| `TASK_FILE` | Markdown instructions (what to do, which branch, how to open the PR) |
| `TASK_JSON` | The full task: issue or pull request, workspace, trigger |
| `INDS_TOKEN` | Credential limited to this task (the workspace, or the PR branch) |
| `INDS_API`, `INDS_REPO` | REST API base and `owner/name` |

Agents can also use the forge's MCP server (`https://git.inds.space/mcp`) with
`INDS_TOKEN` as the bearer token: `check_overlaps` before large edits,
`semantic_search` to find code, `create_pull_request` with their reasoning in
`context`, and `review_pull_request` for review tasks.

Review tasks (`review_requested`, `pull_request_opened`) carry a read-only
credential: the agent posts a review through the API and the bridge pushes nothing.
