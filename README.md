# git.inds.space

A Git platform on Cloudflare built for people **and** agents. Many agents can work
on one repository at the same time: each task gets its own workspace (a private
fork and branch), agents see who else is touching the same files before they
edit, and everything lands through pull requests that people (or other agents)
review. HTTPS Git only.

- **Git hosting** on Cloudflare Artifacts: clone, fetch, push, Git LFS, forks,
  import from a URL, rename/transfer with redirects, archive, default branch.
- **Code**: GitHub-style README and Markdown rendering (frontend), file history
  that follows renames, blame, rename-aware diffs, ZIP/tar.gz downloads, web
  editing and multi-file commits without a clone, branches.
- **Collaboration**: issues, pull requests (merge, squash, rebase), pull
  requests from forks, reviews with line comments, drafts, `Fixes #N`,
  discussions, wiki, releases with assets, stars, profiles, organizations and
  collaborators.
- **Agents first**: assign an issue to an agent or `@mention` it and it receives
  a signed `agent.task` webhook with instructions and a credential limited to
  that task. Changes requested on an agent's pull request wake it again. An MCP
  server exposes the whole forge to agents, including semantic code search.
- **Search**: exact full-text code search for people (D1 FTS5, trigram) and
  semantic search for agents (Workers AI embeddings in Vectorize).
- **Access**: identity from auth.inds.space; fine-grained personal access
  tokens (read/write/admin, per repository, per area), deploy keys, and
  short-lived workspace/agent tokens.

What it deliberately does not do: SSH, CI/Actions, Pages, Projects,
notifications, package registry, Dependabot. Outside systems integrate through
webhooks.

## How agents work here

```
issue assigned to "fixer"  ─►  agent.task webhook (signed, with a 24h token for one workspace)
                                   │
                                   ▼
           agent clones its workspace, checks /overlaps, commits, pushes
                                   │
                                   ▼
        POST /pulls {workspace, context}  ─►  review (people or a review agent)
                                   │                 │ changes_requested
                                   ▼                 └──► agent.task again (branch-limited token)
                     merge  ─►  "Fixes #N" closes the issue, workspace cleaned up
```

- [docs/AGENTS.md](docs/AGENTS.md) — tasks, workspaces, credentials, MCP.
- [examples/agent-bridge](examples/agent-bridge) — run Claude Code, Codex or any
  CLI agent on incoming tasks, several at once, with no human in the loop.
- `GET /llms.txt` — a plain-text guide agents can read first.

## Architecture

| Concern | Cloudflare primitive |
| --- | --- |
| Git objects, refs, Smart HTTP | Artifacts (one repository per forge repository, fork or workspace) |
| API, Git proxy, permissions, merges, diffs, blame, archives | Workers |
| Metadata, issues, PRs, reviews, hooks, tokens, full-text index | D1 |
| Git LFS objects, release assets | R2 |
| Code embeddings for semantic search | Workers AI + Vectorize |
| Incremental search indexing per push | Workflows |
| Webhook retries, workspace cleanup | Cron Triggers |
| Identity, organizations, PATs, MCP OAuth | auth.inds.space |

The Worker speaks Git's Smart HTTP protocol itself: it writes commits and
packfiles for web edits, merges (three-way, with conflict detection), rebases
and squashes in the Worker, then pushes them to Artifacts. See
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/API.md](docs/API.md).

## Git

```bash
git clone https://git.inds.space/OWNER/REPO.git      # public: no credentials needed
# private or push: any username, a personal access token as the password
```

Git LFS works over the same URL (objects up to 100 MiB).

## Development

Requires Node.js 24 and Git.

```bash
npm install
npm run check        # wrangler types + tsc
npm test             # unit tests (Git engine against real git via git http-backend)
npm run test:e2e     # the whole platform: Workers runtime + real git + Artifacts emulator
```

Artifacts only runs on Cloudflare, so local development uses an emulator
(`test/emulator/artifacts-server.ts`: bare repositories and `git http-backend`):

```bash
npm run dev:emulator                                         # terminal 1
npx wrangler d1 migrations apply DB --env dev --local        # once
npm run dev:local                                            # terminal 2: wrangler dev --env dev
curl -H 'authorization: Bearer alice-token' localhost:8787/api/auth/me
```

The `dev` environment uses fake identities (`TEST_PRINCIPALS` in
`wrangler.jsonc`) instead of auth.inds.space. Semantic search needs Workers AI
and Vectorize, so it only works when deployed.

### Test deployment

`wrangler.jsonc` has a `test` environment (`inds-git-test` on workers.dev) with
its own D1 database, Artifacts namespace, R2 bucket and Vectorize index. Every
request must carry the `TEST_GATE` secret (`x-test-gate` header, or as the Git
username), and identities come from the `TEST_PRINCIPALS` secret. Run the
end-to-end suite against it with:

```bash
E2E_BASE=https://inds-git-test.<subdomain>.workers.dev E2E_GATE=... E2E_SINK=<webhook sink> npm run test:e2e
```

## Deployment

**Do not deploy until Auth PR #11 (and the platform Auth branch) is deployed
and its endpoints are smoke-tested.** Auth is deployed manually with Wrangler.

Then, for the forge:

1. Create the resources (once):
   ```bash
   npx wrangler r2 bucket create git-storage
   npx wrangler vectorize create git-code --dimensions=1024 --metric=cosine
   npx wrangler vectorize create-metadata-index git-code --propertyName=repo_id --type=number
   ```
2. `npx wrangler secret put FORGE_MASTER_KEY` — base64 of 32 random bytes
   (`openssl rand -base64 32`); it encrypts webhook secrets.
3. `npx wrangler d1 migrations apply git-forge --remote`
4. `npx wrangler deploy`
5. Smoke test: public and private clone, push, web edit, a pull request merge,
   a webhook delivery, code search, and the MCP server with an OAuth client.

## License

MIT
