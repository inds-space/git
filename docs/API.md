# API

Base URL `https://git.inds.space`. JSON in and out. Authenticate with the
auth.inds.space session cookie (browsers) or `Authorization: Bearer <token>`
(personal access token, MCP OAuth token, or forge token `inds_rt_…`). Errors
are `{"error": "message"}` with a meaningful status; unknown and unreadable
private repositories both return 404.

Lists take `page` and `per_page` and return `hasMore`.

## Account and discovery

| Method | Path | |
| --- | --- | --- |
| GET | `/api/auth/me` | The current principal, including token limits |
| GET POST | `/api/auth/git-keys` | List / create Git access tokens (proxied to Auth) |
| DELETE | `/api/auth/git-keys/{id}` | Revoke one |
| GET | `/api/users?usernames=a,b` | Resolve usernames (signed in) |
| GET | `/api/owners/{owner}` | Profile and visible repositories |
| GET | `/api/owners/{owner}/starred` | Repositories a user starred |
| GET POST | `/api/owners/{owner}/hooks` | Owner-wide webhooks and agents (owner or org admins) |
| PATCH DELETE | `/api/owners/{owner}/hooks/{id}` | |
| GET | `/api/owners/{owner}/hooks/{id}/deliveries` | |
| GET | `/api/repos?q=&sort=updated\|stars` | Repositories you can see |
| POST | `/api/repos` | `{name, owner?, ownerType?: "user"\|"org", description?, visibility?: "public"\|"private" (default private), readme?, defaultBranch?}` |
| POST | `/api/repos/import` | `{url, branch?, name, owner?, ownerType?, description?, visibility?}` — one-time import of a public HTTPS repository |
| GET | `/api/search/code?q=&path=&extension=` | Full-text search across repositories you can read |

## Repository (`/api/repos/{owner}/{repo}`)

| Method | Path | |
| --- | --- | --- |
| GET | `` | `{repository, permission, cloneUrl, empty, state, parent, viewer}` |
| PATCH | `` | Admin: `{description, visibility, defaultBranch, archived, name, owner, ownerType}` (rename/transfer keep redirects) |
| DELETE | `` | Admin: `{confirm: "owner/repo"}` |
| GET POST | `/forks` | List forks / fork `{owner?, ownerType?, name?, defaultBranchOnly?}` |
| GET PUT DELETE | `/star` | Star status / star / unstar |
| GET | `/stargazers` | |
| GET | `/collaborators` | Admin |
| PUT DELETE | `/collaborators/{username}` | Admin: `{permission: "read"\|"write"\|"admin"}` |
| GET POST | `/keys` | Deploy keys: `{title, permission: "read"\|"write"}` → `{key, token}` (shown once) |
| DELETE | `/keys/{id}` | |
| GET POST | `/hooks` | Admin. Webhook `{url, secret?, events?: ["*"] or names}` or agent `{kind: "agent", name, url, secret?, events?: triggers}` → `{hook, secret}` |
| PATCH DELETE | `/hooks/{id}` | |
| GET | `/hooks/{id}/deliveries` | Last 50 deliveries with status and response |
| POST | `/hooks/{id}/ping` | |

Webhook events: `push`, `repository`, `pull_request`, `pull_request_review`,
`pull_request_comment`, `issue`, `issue_comment`, `discussion`,
`discussion_comment`, `release`, `star`, `workspace`. Agent triggers:
`assigned`, `mentioned`, `review_requested`, `changes_requested`,
`pull_request_opened`.

### Code

| Method | Path | |
| --- | --- | --- |
| GET | `/branches` | `{defaultBranch, branches: [{name, sha, default, commit}], tags}` |
| POST | `/branches` | `{name, from?}` |
| DELETE | `/branches?name=` | |
| GET | `/tree?ref=&path=` | Directory entries and the README path |
| GET | `/blob?ref=&path=` | Text content (up to 1 MiB), `binary`, `lfs: {oid, size, stored}` for LFS pointers |
| GET | `/raw?ref=&path=` | File bytes (LFS objects resolved); never rendered as active content |
| GET | `/history?ref=&path=&cursor=&cursorPath=` | Commits that changed a file, following renames; `next` continues |
| GET | `/blame?ref=&path=` | `{lines, ranges: [{start, count, commit, path}], commits, complete}` |
| GET | `/archive?ref=&format=zip\|tar.gz` | Snapshot download |
| PUT | `/contents` | Create or update one file: `{path, content, encoding?: "utf-8"\|"base64", sha? (required to update), branch?, newBranch?, message?}` |
| DELETE | `/contents` | `{path, sha, branch?, message?}` |
| POST | `/commits` | `{branch, message, changes: [{path, content?, encoding?, delete?, executable?}], startFrom?, expectedHeadSha?}` |
| GET | `/commits?ref=` | First-parent log |
| GET | `/commits/{sha}` | Commit with file patches (renames detected) |
| GET | `/compare?base=&head=` | Commits and patches between two refs |
| GET | `/search/code?q=&path=&extension=` | Full-text search in this repository (default branch) |
| GET | `/search/semantic?q=&limit=` | Semantic search: ranked snippets with line ranges |
| GET | `/search/status` | Index state |
| POST | `/search/reindex` | Admin |

### Issues and discussions

`/issues` and `/discussions` share one shape.

| Method | Path | |
| --- | --- | --- |
| GET | `/issues?state=open\|closed\|all&q=` | |
| POST | `/issues` | `{title, body?}` (`@agent` in the body dispatches it) |
| GET | `/issues/{n}` | Issue with comments |
| PATCH | `/issues/{n}` | `{title?, body?, state?, assignedAgent?}` — assigning an agent dispatches it |
| POST | `/issues/{n}/comments` | `{body}` |
| PATCH DELETE | `/issues/{n}/comments/{id}` | |

Discussions add `category` (`general`, `ideas`, `q-a`, `show-and-tell`, `announcements`).

### Pull requests

| Method | Path | |
| --- | --- | --- |
| GET | `/pulls?state=open\|closed\|merged\|all` | |
| POST | `/pulls` | `{title, body?, base?, head, headRepo?: "owner/fork", workspace?, draft?, context?, sessionUrl?}` |
| GET | `/pulls/{n}` | `{item, comments, reviews, viewer}`; line comments carry `path`, `line`, `side`, `in_reply_to` |
| PATCH | `/pulls/{n}` | `{title?, body?, state?, base?, draft?, context?}` |
| GET | `/pulls/{n}/files` | Patches against the merge base |
| GET | `/pulls/{n}/commits` | |
| GET | `/pulls/{n}/mergeability` | `{mergeable, reason?, conflicts?, methods, reviews, draft}` |
| POST | `/pulls/{n}/merge` | `{method: "merge"\|"squash"\|"rebase", title?, message?, deleteBranch?, expectedHeadSha?}` |
| POST | `/pulls/{n}/reviews` | `{state: "approved"\|"changes_requested"\|"commented", body?, comments?: [{path, line, side?, body}]}` |
| POST | `/pulls/{n}/comments` | `{body, path?, line?, side?, inReplyTo?}` |
| PATCH DELETE | `/pulls/{n}/comments/{id}` | |
| POST | `/pulls/{n}/agent-review` | `{agent}` |

Merging closes issues referenced with `Fixes/Closes/Resolves #N` and the
workspace's issue.

### Agents and workspaces

| Method | Path | |
| --- | --- | --- |
| GET | `/agents` | Agents available here |
| GET POST | `/workspaces` | List / create `{task, base?, agent?, issue?}` → `{workspace, token}` |
| GET | `/workspaces/{id}` | |
| POST | `/workspaces/{id}/token` | Fresh 24h token (writers, or the workspace's agent) |
| POST | `/workspaces/{id}/close` | |
| GET | `/overlaps?paths=a.ts,src/lib/&exclude=` | Open pull requests and workspaces changing those paths |

### Releases

| Method | Path | |
| --- | --- | --- |
| GET POST | `/releases` | Create `{tag, target?, name?, body?, draft?, prerelease?}` (creates the tag if needed) |
| GET | `/releases/latest`, `/releases/tags/{tag}`, `/releases/{id}` | |
| PATCH DELETE | `/releases/{id}` | |
| PUT | `/releases/{id}/assets/{name}` | Raw body with `Content-Length` (up to 100 MiB) |
| GET DELETE | `/releases/{id}/assets/{name}` | |

### Wiki

`GET /wiki`, `GET|PUT|DELETE /wiki/{slug}` (`{title, content}`).

### Mirrors

`POST /mirror` (admin) imports content from another forge (GitHub) with its
original numbers, authors and dates, without webhooks or agent dispatch:

```json
{
  "source": "https://github.com/owner/repo",
  "threads": [{
    "kind": "issue|pull|discussion", "number": 12, "title": "", "body": "", "state": "open|closed|merged",
    "author": "octocat", "createdAt": "ISO 8601", "updatedAt": "", "closedAt": "", "category": "ideas",
    "base": "main", "head": "feature", "baseSha": "", "headSha": "", "mergedSha": "", "mergedAt": "", "mergedBy": "", "draft": false,
    "comments": [{ "id": "source id", "author": "", "body": "", "createdAt": "", "updatedAt": "",
                   "path": "", "line": 3, "side": "old|new", "commitSha": "", "reviewId": "", "inReplyTo": "" }],
    "reviews": [{ "id": "", "author": "", "state": "approved|changes_requested|commented", "body": "", "commitSha": "", "createdAt": "" }]
  }],
  "releases": [{ "tag": "v1", "name": "", "body": "", "draft": false, "prerelease": false, "author": "", "createdAt": "", "publishedAt": "" }],
  "wiki": [{ "title": "Home", "content": "", "author": "", "updatedAt": "" }]
}
```

Every field is optional; `source` marks the repository as a mirror
(`repository.mirror_of`). Threads are upserted by number and arrive complete:
comments and reviews missing from a re-import are deleted. `releases` and
`wiki` are complete sets: anything missing is deleted. At most 50 threads per
request. Returns `{threads, releases: [{id, tag, assets: [{name, size}]}]}`;
upload release files with `PUT /releases/{id}/assets/{name}`.

On a mirror, new issues, discussions and pull requests and merges are refused
(409; the source owns them), only admins can push, and they may push
`refs/pull/N/head`, which diffs of mirrored pull requests read.

## Git and LFS

`https://git.inds.space/{owner}/{repo}.git` — Smart HTTP (protocol v0 and v2).
Git LFS batch API at `/{owner}/{repo}.git/info/lfs/objects/batch` (basic
transfer; locking is not supported).

## MCP

`POST /mcp` (Streamable HTTP, JSON responses). Metadata:
`/.well-known/oauth-protected-resource/mcp`. See [AGENTS.md](AGENTS.md).
