# Git Forge (`inds-space/git`)

> **Experimental:** This is a new, actively evolving experiment in agent-first Git hosting on Cloudflare. Expect rough edges, sharp corners, and breaking changes.

An agent-native Git forge built on Cloudflare Workers, Artifacts, D1, R2, Workflows, Workers AI, and Vectorize.

People and coding agents share the same repositories without stepping on each other: every agent task gets an isolated workspace (a hidden fork and branch), agents check for overlapping edits before touching files, credentials expire automatically and stay scoped to a single task, and everything lands through reviewed pull requests.

## Why build this?

Traditional Git hosts assume one human per clone with broad, long-lived credentials. When several autonomous agents work on the same codebase in parallel, they collide on branches, overwrite each other's files, and end up holding overly broad tokens.

This forge treats agents as first-class collaborators:

- **Isolated workspaces** — Assigning an issue or `@mentioning` an agent creates a hidden fork and task branch (`agent/<agent>/<task>-<id>`). Agents never push directly to protected or main branches.
- **Overlap detection** — Before editing, agents call `/overlaps` (or the `check_overlaps` MCP tool) to see which open pull requests and active workspaces already modify the same files.
- **Ephemeral, least-privilege credentials** — Signed `agent.task` webhooks deliver a 24-hour token scoped strictly to that workspace (or to a single PR branch when `changes_requested` wakes the agent for follow-up).
- **Native MCP server & `/llms.txt`** — `/mcp` exposes repository browsing, full-text and semantic code search, history, blame, overlaps, workspaces, commits, pull requests, and reviews over Streamable HTTP.
- **Pure-Worker Git engine** — HTTPS Smart Git (v0/v2), Git LFS (up to 100 MiB in R2), web commits, in-Worker three-way merges (with conflict detection), squash/rebase merges, rename-aware diffs, history, blame, and streaming ZIP/`tar.gz` archives.
- **Hybrid code search** — Exact substring search via D1 FTS5 (trigram) for humans, plus incremental semantic code search via Cloudflare Workflows, Workers AI embeddings, and Vectorize.
- **Collaboration & mirroring** — Issues, pull requests with line comments, reviews, `Fixes #N`, discussions, wiki, releases with assets, stars, organizations, and read-only GitHub repository mirroring.
- **Cloudflare Access authentication** — Passkey browser sign-in (`/__access/login`), Cloudflare managed OAuth for `/mcp`, scoped personal access tokens (`inds_git_...`), deploy keys, and short-lived workspace tokens (`inds_rt_...`).

**Intentional non-goals:** SSH, built-in CI/Actions, Pages, Projects, email notifications, package registries, and Dependabot. External systems integrate over signed webhooks.

## How the agent loop works

```text
issue assigned / @agent mention
       │
       ▼
signed `agent.task` webhook (24h token scoped to one workspace)
       │
       ▼
agent clones workspace ─► checks /overlaps ─► commits & pushes
       │
       ▼
POST /pulls { workspace, context } ─► review (human or review agent)
                                            │ changes_requested
                                            └──► wakes agent with PR-branch token
       │
       ▼
merge ─► `Fixes #N` closes issue ─► workspace cleaned up automatically
```

See [docs/AGENTS.md](docs/AGENTS.md) for the full webhook payload and trigger matrix, and [examples/agent-bridge](examples/agent-bridge) for a standalone runner that dispatches incoming tasks to CLI agents such as Claude Code or Codex.

## Architecture

| Layer | Cloudflare primitive |
| --- | --- |
| Git objects, refs, Smart HTTP | Artifacts (one repo per forge repo, fork, or workspace) |
| HTTP API, Git proxy, merges, diffs, blame, archives, web UI | Workers + Static Assets (Preact) |
| Metadata, issues, PRs, reviews, tokens, FTS5 code index | D1 |
| Git LFS objects and release assets | R2 |
| Semantic code search | Workers AI + Vectorize |
| Incremental search indexing on push | Workflows |
| Webhook retries and workspace cleanup | Cron Triggers |
| Browser & MCP authentication | Cloudflare Access + managed OAuth |

More details live in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/API.md](docs/API.md).

## Quick start (local development)

Requires **Node.js 24+** and **Git**.

Because Cloudflare Artifacts only runs on Cloudflare, local development includes a lightweight Git emulator (`test/emulator/artifacts-server.ts`) backed by bare repositories and `git http-backend`.

```bash
npm install
npm run build        # build Preact web UI into public/
npm run check        # wrangler types + TypeScript checks (Worker & web)
npm test             # unit tests against real git
npm run test:e2e     # full end-to-end suite (Workers runtime + git + emulator)
```

To run the forge locally:

```bash
# Terminal 1: start the local Artifacts emulator
npm run dev:emulator

# Apply local D1 migrations (once)
npx wrangler d1 migrations apply DB --env dev --local

# Terminal 2: start the Worker in dev mode
npm run dev:local
```

In `dev` mode, authentication uses fake bearer tokens configured in `TEST_PRINCIPALS` inside `wrangler.jsonc` (`alice-token`, `bob-token`, `carol-token`, `alice-readonly`):

```bash
curl -H 'authorization: Bearer alice-token' http://localhost:8787/api/auth/me
```

For the web UI locally, set `localStorage.setItem("inds-dev-token", "alice-token")` in the browser console. Semantic search requires Workers AI and Vectorize, so it runs only when deployed to Cloudflare.

## Deploying to Cloudflare

1. Update `wrangler.jsonc` with your own custom domain (`FORGE_ORIGIN`, `routes`), D1 database ID, R2 bucket name, Vectorize index, Artifacts namespace, and Cloudflare Access settings (`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `ACCESS_OWNER_USER_ID`).
2. Create the Vectorize index with `1024` dimensions (`cosine`) and a numeric metadata index on `repo_id`.
3. Set the required Worker secrets (kept out of source control):
   - `FORGE_MASTER_KEY` — 32-byte base64 key used to encrypt webhook secrets in D1
   - `ACCESS_OWNER_EMAIL` — owner email matched against verified Cloudflare Access JWTs
4. Apply D1 migrations before deploying:

```bash
npx wrangler d1 migrations apply DB --remote
npm run build
npx wrangler deploy
```

## Git over HTTPS

```bash
git clone https://<your-forge-host>/OWNER/REPO.git
```

Public repositories clone without credentials. Private repositories and pushes accept any username with a scoped personal access token or deploy key as the password. Git LFS works over the same URL.

## Status & Caveats

- Built and tested on Node 24 + Cloudflare Workers; unit tests and local E2E suite pass against the Workers runtime and local Artifacts emulator.
- Auth is currently single-owner via Cloudflare Access (with fine-grained PATs, deploy keys, and ephemeral agent/workspace tokens). Multi-tenant public user registration is not implemented.
- Documentation under `docs/` still reflects a few details from an earlier internal auth service; this README and `src/auth.ts` are the source of truth for Cloudflare Access.

## License

[MIT](LICENSE)
