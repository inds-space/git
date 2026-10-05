# git.inds.space

Minimal Git forge for IND's Space, built on Cloudflare.

## Architecture

- **Cloudflare Artifacts**: Git repositories and Smart HTTP
- **Worker**: forge API, Git proxy, authorization, CI control plane
- **auth.inds.space**: users, sessions, organizations, PATs
- **D1**: repository metadata, ACLs, issues, PRs, discussions, wiki, CI state, encrypted secrets
- **R2**: CI logs and build artifacts
- **Sandbox / Container**: disposable CI execution, selectable per account/repository

HTTPS Git only. No SSH transport.

## v0 scope

- Repository create/list/get
- Public/private repositories
- HTTPS Git clone/fetch/push proxy
- read/write/admin ACL model
- Issue, PR, discussion, and wiki schema
- CI schema with sandbox/container selection
- AES-GCM secret encryption helpers

## Development

```bash
npm install
npx wrangler types
npm run dev
```

Create the D1 database and R2 bucket, then replace the placeholder IDs in `wrangler.jsonc`.

Apply the schema:

```bash
npx wrangler d1 execute git-forge --local --file=./schema.sql
```

### Required secrets

```bash
npx wrangler secret put AUTH_INTROSPECTION_URL
npx wrangler secret put FORGE_MASTER_KEY
```

`FORGE_MASTER_KEY` must be a base64-encoded 32-byte key. It encrypts CI secrets before they are written to D1.

## Auth contract

The Worker forwards the incoming `Authorization` header to `AUTH_INTROSPECTION_URL`.

The endpoint must return:

```json
{ "active": true, "sub": "user-id", "username": "IND" }
```

Inactive or invalid credentials should return `{"active":false}` or a non-2xx response.

## Git remote

```bash
git clone https://git.inds.space/OWNER/REPO.git
git push origin main
```

The Worker authorizes the request, mints a short-lived Artifacts repo token, and proxies Git Smart HTTP to Cloudflare Artifacts.
