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

## CI

Repositories choose `sandbox` or `container`; onboarding defaults to `sandbox`.

A future `.inds/ci.yml` deliberately uses a tiny DSL:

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

## Secrets

Secret plaintext is encrypted in the Worker with AES-256-GCM before storage.

D1 stores only repository id, secret name, ciphertext, nonce, and key version.

The root encryption key is a Worker secret and is never stored in D1 or injected into CI runners. CI receives only the per-job secrets authorized for that run.
