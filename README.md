# git.inds.space

Minimal Git forge for IND's Space, built on Cloudflare.

## Architecture

- **Cloudflare Artifacts**: Git repositories and Smart HTTP
- **Worker**: forge API, Git proxy, authorization, CI control plane
- **auth.inds.space**: the only identity source for users, sessions, organizations and Git PATs
- **D1**: repository metadata, ACLs, issues, PRs, discussions, wiki, CI state, encrypted secrets
- **R2**: CI logs and build artifacts
- **Sandbox / Container**: disposable CI execution, selectable per account/repository

HTTPS Git only. No SSH transport.

## Auth

The forge does not have its own users or passwords.

Browser requests reuse the existing Better Auth session cookie scoped to `.inds.space`. The Worker forwards that credential to:

```
GET https://auth.inds.space/api/machine/principal
```

Git clients use dedicated IND's Space Git access tokens. Basic and Bearer credentials are normalized by the same Auth endpoint, then repository read/write/admin permissions are enforced by this forge.

Organization IDs, slugs and membership roles also come from Auth. A request cannot self-assert an organization owner ID.

### Git credentials

Create a Git access token from the forge's Tokens page, then use it as the password for HTTPS Git:

```bash
git clone https://YOUR_USERNAME@git.inds.space/OWNER/REPO.git
git push origin main
```

The long-lived credential is an Auth API key. The forge mints a separate five-minute Artifacts read/write token for each Git operation, so Artifacts credentials are never user credentials.

## CI

Add `.inds/ci.yml` to a repository:

```yaml
runner: sandbox        # optional: sandbox (default) or container

on:                    # optional; defaults to push and pull_request
  - push
  - pull_request

jobs:
  test:
    run:
      - npm ci
      - npm test
    secrets: [NPM_TOKEN]   # optional repository secrets for this job
    artifacts: [dist/]     # optional paths uploaded as a .tar.gz
    timeout: 20            # optional minutes, 1-60
```

Jobs run in parallel, each in a fresh Linux sandbox that is destroyed afterwards. `sandbox` is Node.js 24 and Git on a `standard-1` instance; `container` adds a full build toolchain (compilers, Python, jq, …) on `standard-3`. The sandbox clones from the forge through a gateway in the Worker, so no Git credential enters it. Logs and artifacts go to R2.

This is not GitHub Actions: no marketplace, matrices or self-hosted runners. Unknown keys are rejected.

## API

See [docs/API.md](docs/API.md).

## Development

Requires Node.js 24. Deploying (and `wrangler deploy --dry-run`) also needs Docker, to build the CI runner images in `ci/`.

```bash
npm install
npm run check   # wrangler types + tsc
npm test        # node --test; uses the local git binary
npm run dev
```

The tests drive the Git layer (packfiles, ref discovery, merges, pushes) against real Git through `git http-backend`.

Apply the D1 migrations locally:

```bash
npx wrangler d1 migrations apply git-forge --local
```

`migrations/0001_initial.sql` is the original schema and is idempotent, so applying the migrations to the existing database only adds `0002` onwards.

### Required secret

```bash
npx wrangler secret put FORGE_MASTER_KEY
```

`FORGE_MASTER_KEY` must be a base64-encoded 32-byte key. It encrypts CI secrets before they are written to D1.

There is intentionally no Auth client secret in the forge. Identity validation uses the authenticated caller's cookie/session/API key against `auth.inds.space`.

## Deployment gate

Do not deploy `git.inds.space` until the matching Auth integration routes have passed the Auth repository's checks and are deployed first.

Forge deploy order once Auth is live and smoke-tested:

1. `npx wrangler secret put FORGE_MASTER_KEY`
2. `npx wrangler d1 migrations apply git-forge --remote`
3. `npx wrangler deploy` (builds and pushes the runner images; needs Docker)
4. Test public clone, private clone, push, a PR merge, and a CI run end to end.
