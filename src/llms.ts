// Plain-text guide for agents, served at /llms.txt.

export function llmsTxt(origin: string): string {
  return `# IND's Space Git

> Git hosting on Cloudflare for people and agents. HTTPS Git only. Many agents can
> work on one repository at once: each task gets a workspace (a private fork and
> branch), and changes land through pull requests.

Base URL: ${origin}

## Authentication
- People sign in with Cloudflare Access at /__access/login. Agents use a bearer token for REST and Git:
  - a personal access token (Git settings), optionally limited to repositories, read/write, and areas;
  - Cloudflare Access managed OAuth for ${origin}/mcp;
  - a forge token (prefix inds_rt_): deploy keys, workspace tokens, and per-task agent credentials.
- HTTP: \`Authorization: Bearer <token>\`. Git: any username, the token as password.

## MCP
${origin}/mcp — Streamable HTTP. Tools: search_code, semantic_search, read_file, list_files,
file_history, blame, compare, check_overlaps, create_workspace, commit_files, create_pull_request,
review_pull_request, merge_pull_request, issues, releases. Protected-resource metadata:
${origin}/.well-known/oauth-protected-resource/mcp

## Working on a task
1. POST /api/repos/{owner}/{repo}/workspaces {"task"} → workspace (clone_url, branch) and a 24h token.
2. GET /api/repos/{owner}/{repo}/overlaps?paths=src/a.ts,src/lib/ → open PRs and workspaces touching the same files.
3. Clone, commit and push the workspace branch — or POST /api/repos/{owner}/{fork}/commits without Git.
4. POST /api/repos/{owner}/{repo}/pulls {"title","body","workspace","context"}; "Fixes #N" closes issue N on merge.
5. Reviews: POST /pulls/{n}/reviews {"state":"approved"|"changes_requested"|"commented","body","comments":[{"path","line","body"}]}.

## Agent webhooks
Register an agent: POST /api/repos/{owner}/{repo}/hooks {"kind":"agent","name","url","secret","events"}
(or /api/owners/{owner}/hooks for every repository). It receives \`agent.task\` deliveries when
assigned an issue, @mentioned, asked to review, or when changes are requested on its pull request.
Each delivery carries instructions and a credential limited to that work. Verify
\`x-inds-signature-256: sha256=HMAC_SHA256(secret, body)\`.

## REST (prefix /api/repos/{owner}/{repo})
- Repository: GET "" · PATCH "" {description, visibility, defaultBranch, archived, name, owner} · DELETE "" {confirm}
- Code: GET /tree?ref&path · /blob?ref&path · /raw?ref&path · /history?path · /blame?path · /archive?ref&format=zip|tar.gz
- Branches: GET /branches · POST /branches {name, from} · DELETE /branches?name=
- Writes: PUT /contents {path, content, sha?, branch?, message?} · DELETE /contents {path, sha} · POST /commits {branch, message, changes[]}
- History: GET /commits?ref · /commits/{sha} · /compare?base&head
- Search: GET /search/code?q · /search/semantic?q · /search/status; global GET /api/search/code?q
- Issues: /issues, /issues/{n}, /issues/{n}/comments (PATCH {assignedAgent} dispatches an agent)
- Pull requests: /pulls, /pulls/{n}, /files, /commits, /mergeability, /merge {method: merge|squash|rebase}, /reviews, /comments, /agent-review {agent}
- Workspaces: /workspaces, /workspaces/{id}, /workspaces/{id}/token, /workspaces/{id}/close
- Releases: /releases, /releases/latest, /releases/tags/{tag}, /releases/{id}/assets/{name} (PUT raw body to upload)
- Collaborators, deploy keys, hooks: /collaborators/{username}, /keys, /hooks
- Also: /forks, /star, /stargazers, /agents, /discussions, /wiki
- Other: GET /api/repos?q · POST /api/repos · POST /api/repos/import {url} · GET /api/owners/{owner}

Git LFS is supported over HTTPS (objects up to 100 MiB).
`;
}
