# Forge API

JSON over HTTPS. Browser calls use the shared `.inds.space` session cookie; scripts can send a Git access token as `Authorization: Bearer <token>`. State-changing requests that carry a cookie must come from the forge origin.

Errors are `{ "error": "message" }` with a meaningful status: `400` invalid input, `401` sign-in required, `403` insufficient permission, `404` unknown (including repositories you cannot read), `409` state conflict, `422` Git-level problem.

Repository routes are relative to `/api/repos/:owner/:name`. Permissions: **read** (public repo or any access), **write**, **admin**. "Signed in" means any authenticated user who can read the repository.

## Account

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/auth/me` | `{ principal }` or 401 |
| GET, POST | `/api/auth/git-keys` | list / create Git tokens (proxied to Auth, session only) |
| DELETE | `/api/auth/git-keys/:id` | revoke |

## Repositories

| Method | Path | Access | Notes |
| --- | --- | --- | --- |
| GET | `/api/repos` | any | repositories visible to the caller |
| POST | `/api/repos` | signed in | `{ name, ownerType, owner, description, visibility, ciRunner }` |
| GET | `` | read | `{ repository, permission, cloneUrl, empty, lastPushAt }` |
| PATCH | `` | admin | `{ description?, visibility? }` |
| DELETE | `` | admin | body `{ "confirm": "owner/name" }`; removes Git data, metadata, CI logs |
| PUT | `/settings/runner` | admin | `{ runner: "sandbox" \| "container" }` |
| GET | `/secrets` | admin | names and timestamps only |
| PUT, DELETE | `/secrets/:NAME` | admin | `{ value }`; encrypted with AES-256-GCM before storage |

## Code

`ref` is a branch, tag or full commit id and defaults to the default branch. `path` is repository-relative.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/branches` | `{ defaultBranch, branches: [{ name, sha, default, commit }], tags }` |
| DELETE | `/branches?name=` | write; the default branch cannot be deleted |
| GET | `/tree?ref=&path=` | `{ commit, entries: [{ name, path, type, mode, sha }], readme }`; `type` is `tree`, `blob`, `exec`, `symlink` or `gitlink` |
| GET | `/blob?ref=&path=` | `{ size, binary, truncated, content }`; text content up to 1 MiB |
| GET | `/raw?ref=&path=` | file bytes, served inert (`text/plain` unless image/PDF, sandbox CSP) |
| GET | `/commits?ref=&page=` | first-parent history, 30 per page, `hasMore` |
| GET | `/commits/:sha` | commit plus file patches against its first parent |
| GET | `/compare?base=&head=` | `base...head`: merge base, commits, file patches, `status` (`ahead`/`behind`/`diverged`) |

A commit is `{ sha, tree, parents, subject, message, author: { name, email, date }, committer }`. A file patch is `{ path, status, oldMode, newMode, additions, deletions, binary, tooLarge, hunks: [{ oldStart, oldLines, newStart, newLines, lines: [{ t: " " | "+" | "-", s }] }] }`.

## Issues and discussions

Issues, pull requests and discussions share one number sequence per repository.

| Method | Path | Access | Notes |
| --- | --- | --- | --- |
| GET | `/issues?state=open\|closed\|all&q=&page=` | read | `{ items, counts, hasMore }`; items include `comment_count` |
| POST | `/issues` | signed in | `{ title, body }` |
| GET | `/issues/:n` | read | `{ item, comments, viewer }` |
| PATCH | `/issues/:n` | author or write | `{ title?, body?, state? }` |
| POST | `/issues/:n/comments` | signed in | `{ body }` |
| PATCH | `/issues/:n/comments/:id` | comment author | `{ body }` |
| DELETE | `/issues/:n/comments/:id` | comment author or write | |

`/discussions` mirrors `/issues`, plus `category` (`general`, `ideas`, `q-a`, `show-and-tell`, `announcements`; announcements need write) on create, update and as a list filter.

`viewer` is `{ signedIn, canComment, canEdit, canModerate, id }` so clients can show the right controls.

## Pull requests

| Method | Path | Access | Notes |
| --- | --- | --- | --- |
| GET | `/pulls?state=open\|closed\|merged\|all` | read | |
| POST | `/pulls` | signed in | `{ title, body, base, head }`; both branches must exist and differ |
| GET | `/pulls/:n` | read | `{ item, comments, checks, viewer: { …, canMerge } }`; open PRs refresh branch tips |
| PATCH | `/pulls/:n` | author or write | `{ title?, body?, state?: "open" \| "closed", base? }` |
| GET | `/pulls/:n/files` | read | patches for `base...head` |
| GET | `/pulls/:n/commits` | read | |
| GET | `/pulls/:n/mergeability` | read | `{ mergeable, fastForward }` or `{ mergeable: false, reason, conflicts? }` |
| POST | `/pulls/:n/merge` | write | `{ method: "merge" \| "squash", title?, message?, deleteBranch?, expectedHeadSha? }` |
| POST/PATCH/DELETE | `/pulls/:n/comments[/:id]` | as issues | |

Merging runs in the Worker: a three-way tree merge with line-level merging of files changed on both sides. Real conflicts return `409` with the conflicting paths; resolve them locally and push. The merge is pushed with the expected base sha, so a base branch that moved in the meantime is never overwritten.

Pushing a branch updates open PRs that use it as head. A PR whose head commit lands in its base by a direct push is marked merged.

## Wiki

| Method | Path | Access | Notes |
| --- | --- | --- | --- |
| GET | `/wiki` | read | page list; `home` first |
| GET | `/wiki/:slug` | read | |
| PUT | `/wiki/:slug` | write | `{ title, content }` creates or replaces |
| DELETE | `/wiki/:slug` | write | |

Slugs are lowercase letters, digits and dashes.

## CI

| Method | Path | Access | Notes |
| --- | --- | --- | --- |
| GET | `/ci/runs?sha=&pull=&ref=&page=` | read | newest first |
| POST | `/ci/runs` | write | `{ ref }` manual run, ignores `on` filters |
| GET | `/ci/runs/:id` | read | `{ run, jobs }` |
| POST | `/ci/runs/:id/cancel` | write | |
| POST | `/ci/runs/:id/rerun` | write | new run with the same commit and trigger |
| GET | `/ci/runs/:id/jobs/:job/log` | read | `text/plain`; poll until header `x-ci-complete: true` |
| GET | `/ci/runs/:id/jobs/:job/artifact` | read | `.tar.gz` of the job's `artifacts` paths |
| GET | `/ci/status/:sha` | read | latest run per trigger and a combined `state`: `passed`, `failed`, `pending`, `cancelled` or `null` |

Run statuses: `queued`, `running`, `passed`, `failed`, `cancelled`. A run with an invalid `.inds/ci.yml` is created as `failed` with `error` set.
