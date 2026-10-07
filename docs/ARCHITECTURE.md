# Architecture

## Product boundary

This project is intentionally a small forge, not a GitHub clone.

### Build

- repositories and permissions
- HTTPS Git clone/fetch/push
- issues
- pull requests
- discussions
- wiki
- CI with sandbox/container runners
- encrypted repository CI secrets

### Do not build

- SSH Git
- Pages hosting
- Projects
- notifications
- Dependabot
- package registry
- Actions marketplace
- self-hosted runners

## Cloudflare primitives

| Capability | Primitive |
| --- | --- |
| Git object/ref storage and Smart HTTP | Artifacts |
| Request/API control plane | Workers |
| Users/orgs/PAT validation | auth.inds.space |
| Forge metadata | D1 |
| Encrypted CI secret ciphertext | D1 |
| CI logs and build artifacts | R2 |
| Default CI execution | Sandbox |
| Optional CI execution | Container |
| Durable CI orchestration | Workflows |
| CI job execution | Durable Object + Containers (Linux sandbox) |

## Repository naming

Public identity: `OWNER/REPO`.

The current physical Artifacts name is `owner--repo`, keeping public routing independent from the backing namespace.

## Git proxy

1. Git contacts `https://git.inds.space/OWNER/REPO.git`.
2. Worker resolves repository metadata in D1.
3. Worker authenticates the IND token/PAT through `auth.inds.space`.
4. Worker checks read/write permission.
5. Worker mints a five-minute repo-scoped Artifacts token.
6. Worker forwards Smart HTTP to the Artifacts remote.
7. The Artifacts credential is never the user's long-lived credential.

Public repositories allow anonymous reads. Push always requires write access.

## Code browsing and merges

Trees, blobs and history come straight from the Artifacts binding (`readTree`, `readBlob`, `readCommit`, `log`, `readFile`). Branch lists come from Smart HTTP ref discovery against the Artifacts remote with a short-lived read token.

Pull request merges run in the Worker, without a checkout:

1. Find the merge base by walking both histories newest-first.
2. Merge the trees three ways; files changed on both sides are merged line by line (diff3). Anything else changed on both sides is a conflict and is left for the author to resolve locally.
3. Write new blob/tree/commit objects into a packfile (merge commit or squash commit).
4. Push it through `git-receive-pack` with the expected old base sha, so a concurrent push is rejected rather than overwritten.

After every client push the Git proxy compares refs before and after, then triggers CI, updates open PRs that use the pushed branch as head, and marks PRs merged when their head lands in the base by push.

## CI

Repositories choose `sandbox` or `container`; onboarding defaults to `sandbox`. `.inds/ci.yml` may override it.

`.inds/ci.yml` deliberately uses a tiny DSL:

```yaml
runner: sandbox

on:
  - push
  - pull_request

jobs:
  test:
    run:
      - npm ci
      - npm test
```

No GitHub Actions compatibility layer is planned.

Execution:

1. A push, pull request, manual run or re-run reads `.inds/ci.yml` at the commit, checks `on` filters, and records a run with its jobs in D1.
2. A Workflow instance (`CiWorkflow`) per run marks it running and starts every job in parallel, without retries.
3. Each job gets its own `CiRunner` Durable Object, which starts a Linux sandbox on Containers with the runner profile's image and instance size:

   | Runner | Image | Instance |
   | --- | --- | --- |
   | `sandbox` | `ci/sandbox.Dockerfile`: Node.js 24 + Git | `standard-1` |
   | `container` | `ci/container.Dockerfile`: + build-essential, Python, jq, zip… | `standard-3` |

4. The sandbox clones `https://git.inds.space/OWNER/REPO.git`. That HTTPS traffic is intercepted and answered by `CiGitGateway` inside the Worker, which only allows fetching that repository and adds a short-lived Artifacts read token. No credential enters the sandbox.
5. Each command runs with `bash -eo pipefail` under a job deadline. Output streams into R2 (`runs/<run>/jobs/<job>/log.txt`), with secret values masked.
6. Optional `artifacts` paths are uploaded to R2 as one `.tar.gz` per job.
7. The container is destroyed and the run status is derived from its jobs.

## Secrets

Secret plaintext is encrypted in the Worker with AES-256-GCM before storage.

D1 stores only repository id, secret name, ciphertext, nonce, and key version.

The root encryption key is a Worker secret and is never stored in D1 or injected into CI runners. A job receives only the secrets it lists in `secrets:`, decrypted by its runner Durable Object and passed as environment variables to its commands. Values are masked in logs on a best-effort basis; code in the job can still read them, as in any CI system.
