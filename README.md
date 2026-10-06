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

## Development

```bash
npm install
npx wrangler types
npm run check
npm run dev
```

Apply the D1 schema locally:

```bash
npx wrangler d1 execute git-forge --local --file=./schema.sql
```

### Required secret

```bash
npx wrangler secret put FORGE_MASTER_KEY
```

`FORGE_MASTER_KEY` must be a base64-encoded 32-byte key. It encrypts CI secrets before they are written to D1.

There is intentionally no Auth client secret in the forge. Identity validation uses the authenticated caller's cookie/session/API key against `auth.inds.space`.

## Deployment gate

Do not deploy `git.inds.space` until the matching Auth integration routes have passed the Auth repository's checks and are deployed first.
