# Architecture

## Product boundary

A Git platform that people and agents share. Build: repositories and
permissions, HTTPS Git (with LFS), code browsing and search, issues, pull
requests and reviews, discussions, wiki, releases, webhooks, and agent
workflows. Do not build: SSH, CI/Actions, Pages, Projects, notifications,
package registry, Dependabot, self-hosted runners.

## Requests

```
git client / browser / agent / MCP client
        │
        ▼
   Worker (src/index.ts)
   ├─ /OWNER/REPO.git/*          Git proxy (src/git.ts) and LFS (src/lfs.ts)
   ├─ /api/*                     REST API (src/app.ts → src/api.ts)
   ├─ /mcp                       MCP server, a wrapper over the REST API (src/mcp.ts)
   ├─ /.well-known/oauth-protected-resource, /llms.txt
   └─ everything else            web app (web/, Preact, built into public/ as static assets)
```

Identity always comes from auth.inds.space (`/api/machine/principal`): session
cookies, personal access tokens and MCP OAuth access tokens. Forge-minted
repository tokens (`inds_rt_…`, SHA-256 hashed in D1) cover deploy keys and
the short-lived workspace and agent credentials.

### Permissions

A request's effective permission on a repository is the minimum of what the
user has (owner, organization role, collaborator) and what the credential
allows. Auth-issued tokens carry a grant: permission (read/write/admin), an
optional repository list, and areas (code, issues, pulls, discussions, wiki,
releases, admin). Forge tokens list repository ids directly, plus optional
branch globs for pushes. Deploy keys can only use Git. Archived repositories
reject every write.

## Git

Each forge repository, fork and workspace is one Artifacts repository named
`r-<random>`; the public `OWNER/REPO` maps to it in D1, so renames and
transfers are metadata changes (old names keep redirecting).

The Git proxy authenticates the caller, checks permission, mints a 5-minute
Artifacts token, and streams Smart HTTP to Artifacts. Before forwarding a push
it reads the ref-update commands and rejects pushes to `refs/pull/*`, deleting
the default branch, and branches outside a token's globs. Ref advertisements
are rewritten so `HEAD` points at the forge's default branch (Artifacts fixes
HEAD at creation). After a push the Worker emits events, updates pull request
heads, notices pull requests merged by push, and schedules search indexing.

The Worker also writes Git itself (`src/objects.ts`, `src/gitproto.ts`):
commits and packfiles for web edits and the commits API, three-way merges with
line-level diff3 (`src/merge.ts`), squash and rebase merges, tags for releases,
and pull request heads from forks (fetched from the fork with upload-pack and
pushed into the base repository as `refs/pull/N/head`). Diffs detect renames;
file history and blame follow the first-parent chain across renames
(`src/history.ts`, `src/blame.ts`); archives stream ZIP and tar.gz
(`src/archive.ts`).

## Agents

- **Workspaces** (`src/workspaces.ts`): a hidden fork plus a branch
  `agent/<agent>/<task>-<id>` for one task. Many workspaces can exist on one
  repository; nothing reaches the repository until a pull request merges.
  Finished workspaces are deleted a day later, idle ones after a week.
- **Agents** are webhooks of kind `agent` on a repository or owner. Assigning an
  issue, `@mentioning` (by someone with write access), requesting a review, or
  requesting changes on the agent's pull request sends an `agent.task`
  delivery (`src/agents.ts`). The credential is minted when the delivery is
  attempted and never stored; deliveries keep only its description.
- **Overlaps** (`src/overlaps.ts`): which open pull requests and workspaces
  change given files, so concurrent agents can avoid conflicts.
- **MCP** (`src/mcp.ts`): stateless Streamable HTTP. OAuth resource
  `https://git.inds.space/mcp` with scopes `git:read`/`git:write` at
  auth.inds.space (clients register with Client ID Metadata Documents); PATs
  and forge tokens work as bearer tokens too.

## Webhooks

Deliveries are signed with `x-inds-signature-256: sha256=HMAC-SHA256(secret, body)`;
secrets are encrypted in D1 with `FORGE_MASTER_KEY`. Failed deliveries retry
after 1, 5, 30, 120 and 360 minutes (cron), and history is kept for a week.
Workspace events are delivered to the parent repository's hooks.

## Search

`IndexWorkflow` (`src/search/indexer.ts`) moves each repository's index from
the last indexed commit of the default branch to the new one, touching only
changed files. Text files up to 256 KiB go into a D1 FTS5 table with the
trigram tokenizer (any substring of 3+ characters matches) and, in 60-line
chunks, through `@cf/qwen/qwen3-embedding-0.6b` into Vectorize (1024
dimensions, cosine, filtered by a `repo_id` metadata index).

## Storage

| Data | Where |
| --- | --- |
| Git objects and refs | Artifacts |
| Repositories, issues, PRs, reviews, comments, discussions, wiki, releases, hooks, deliveries, tokens, workspaces, stars, profiles | D1 |
| Full-text index | D1 (`code_fts`) |
| Embeddings | Vectorize |
| LFS objects (`lfs/<oid>`), release assets (`releases/<repo>/<release>/…`) | R2 |

LFS objects are content-addressed and shared, but a repository only gains
access to an object by uploading it (R2 verifies the SHA-256) or by forking a
repository that has it.
