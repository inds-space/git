import { archiveStream, type ArchiveFormat } from "./archive.ts";
import { displayName, requireArea, requirePermission } from "./auth.ts";
import {
  branchRef,
  isValidBranchName,
  normalizePath,
  openRemote,
  readRefs,
  resolveCommit,
  resolvePath,
  SHA_PATTERN,
  shortRefName,
} from "./artifacts.ts";
import { blame, fileHistory } from "./blame.ts";
import { applyChanges, buildCommit, emptyPack, TreeEditError, type FileChange } from "./commits.ts";
import { isBinary } from "./diff.ts";
import { listRefs, pushRefs } from "./gitproto.ts";
import { commitsSince, diffTrees, HistoryLimitError, mergeBase, patchFiles } from "./history.ts";
import { fail, json, noContent, pageParams, readJson, text } from "./http.ts";
import { ZERO_SHA } from "./objects.ts";
import { afterPush } from "./push.ts";
import { canPushBranch } from "./tokens.ts";
import type { AuthPrincipal, RepoContext } from "./types.ts";

const MAX_TEXT_BLOB = 1024 * 1024;

function commitJson(commit: ArtifactsCommitMetadata) {
  const newline = commit.message.indexOf("\n");
  return {
    sha: commit.hash,
    tree: commit.treeHash,
    parents: commit.parents,
    subject: newline < 0 ? commit.message : commit.message.slice(0, newline),
    message: commit.message,
    author: { ...commit.author, date: new Date(commit.authoredAt * 1000).toISOString() },
    committer: { ...commit.committer, date: new Date(commit.committedAt * 1000).toISOString() },
  };
}

/** Default branch as stored, falling back to HEAD or the first branch if it does not exist. */
export function effectiveDefaultBranch(ctx: RepoContext, refs: { head: string | null; refs: Map<string, string> }): string | null {
  if (refs.refs.has(branchRef(ctx.repo.default_branch))) return ctx.repo.default_branch;
  if (refs.head && refs.refs.has(refs.head)) return shortRefName(refs.head);
  for (const name of refs.refs.keys()) if (name.startsWith("refs/heads/")) return shortRefName(name);
  return null;
}

function refParam(ctx: RepoContext): string {
  return ctx.url.searchParams.get("ref") || ctx.repo.default_branch;
}

export async function listBranches(ctx: RepoContext): Promise<Response> {
  const refs = await readRefs(ctx.env, ctx.repo);
  const defaultBranch = effectiveDefaultBranch(ctx, refs);
  using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);

  const branchEntries = [...refs.refs].filter(([name]) => name.startsWith("refs/heads/"));
  const tips = await Promise.all(branchEntries.slice(0, 100).map(async ([ref, sha]) => {
    const commit = await artifact.readCommit(sha).catch(() => null);
    return {
      name: shortRefName(ref),
      sha,
      default: shortRefName(ref) === defaultBranch,
      commit: commit ? commitJson(commit) : null,
    };
  }));
  tips.sort((a, b) =>
    Number(b.default) - Number(a.default) ||
    (b.commit?.committer.date ?? "").localeCompare(a.commit?.committer.date ?? "")
  );

  const tags = [...refs.refs]
    .filter(([name]) => name.startsWith("refs/tags/"))
    .map(([ref, sha]) => ({ name: shortRefName(ref), sha: refs.peeled.get(ref) ?? sha }));

  return json({ defaultBranch, branches: tips, truncated: branchEntries.length > 100, tags });
}

export async function deleteBranch(ctx: RepoContext): Promise<Response> {
  const name = ctx.url.searchParams.get("name") || "";
  const principal = requireBranchWrite(ctx, name);
  const remote = await openRemote(ctx.env, ctx.repo, "write");
  const refs = await listRefs(remote);
  const sha = refs.refs.get(branchRef(name));
  if (!sha) throw fail(404, "Unknown branch");
  if (name === effectiveDefaultBranch(ctx, refs)) throw fail(409, "The default branch cannot be deleted");

  const result = await pushRefs(remote, [{ ref: branchRef(name), old: sha, new: ZERO_SHA }], null);
  if (!result.ok) throw fail(409, "Branch could not be deleted", { reason: result.unpackError ?? result.refs.get(branchRef(name)) });
  ctx.exec.waitUntil(afterPush(ctx.env, ctx.exec, ctx.repo, refs, principal).catch((error) => console.error("post-push failed", error)));
  return noContent();
}

export async function getTree(ctx: RepoContext): Promise<Response> {
  const ref = refParam(ctx);
  const path = normalizePath(ctx.url.searchParams.get("path") || "");
  using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);
  const commit = await resolveCommit(artifact, ref);
  const target = await resolvePath(artifact, commit.treeHash, path);
  if (!target) throw fail(404, "Path not found");
  if (target.type !== "tree") throw fail(409, "Path is a file", { type: target.type });

  const entries = (await artifact.readTree(target.hash)) ?? [];
  entries.sort((a, b) => Number(b.type === "tree") - Number(a.type === "tree") || a.name.localeCompare(b.name));
  const readme = entries.find((entry) => entry.type !== "tree" && /^readme(\.(md|markdown|txt))?$/i.test(entry.name));

  return json({
    ref,
    commit: commitJson(commit),
    path,
    entries: entries.map((entry) => ({
      name: entry.name,
      path: path ? `${path}/${entry.name}` : entry.name,
      type: entry.type,
      mode: entry.mode,
      sha: entry.hash,
    })),
    readme: readme ? (path ? `${path}/${readme.name}` : readme.name) : null,
  });
}

export async function getBlob(ctx: RepoContext): Promise<Response> {
  const ref = refParam(ctx);
  const path = normalizePath(ctx.url.searchParams.get("path") || "");
  if (!path) throw fail(400, "path is required");
  using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);
  const commit = await resolveCommit(artifact, ref);
  const target = await resolvePath(artifact, commit.treeHash, path);
  if (!target) throw fail(404, "Path not found");
  if (target.type === "tree") throw fail(409, "Path is a directory", { type: "tree" });
  if (target.type === "gitlink") {
    return json({ ref, commit: commitJson(commit), path, type: "gitlink", sha: target.hash, size: 0, binary: false, truncated: false, content: null });
  }

  const blob = await artifact.readBlob(target.hash);
  if (!blob) throw fail(404, "Object not found");
  const head = new Uint8Array(await blob.slice(0, Math.min(blob.size, MAX_TEXT_BLOB)).arrayBuffer());
  const binary = isBinary(head);
  const truncated = blob.size > MAX_TEXT_BLOB;
  const lfs = binary ? null : lfsPointer(head);
  return json({
    lfs: lfs ? { ...lfs, stored: await hasLfsObject(ctx, lfs.oid) } : null,
    ref,
    commit: commitJson(commit),
    path,
    type: target.type,
    mode: target.mode,
    sha: target.hash,
    size: blob.size,
    binary,
    truncated,
    content: binary ? null : new TextDecoder().decode(head),
  });
}

const LFS_POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([0-9a-f]{64})\nsize (\d+)\n/;

/** Parse a Git LFS pointer file. */
export function lfsPointer(bytes: Uint8Array): { oid: string; size: number } | null {
  if (bytes.length > 1024) return null;
  const match = new TextDecoder().decode(bytes).match(LFS_POINTER);
  return match ? { oid: match[1], size: Number(match[2]) } : null;
}

async function hasLfsObject(ctx: RepoContext, oid: string): Promise<boolean> {
  const row = await ctx.env.DB.prepare("SELECT 1 FROM lfs_objects WHERE repo_id = ?1 AND oid = ?2").bind(ctx.repo.id, oid).first();
  return !!row;
}

const INLINE_TYPES = /^(image\/(png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)|application\/pdf|text\/plain)/;

/**
 * Raw file bytes. Served from the forge origin, so it must never render as
 * active content: everything that is not an inert image/PDF is text/plain,
 * with a sandbox CSP and nosniff.
 */
export async function getRaw(ctx: RepoContext): Promise<Response> {
  const ref = refParam(ctx);
  const path = normalizePath(ctx.url.searchParams.get("path") || "");
  if (!path) throw fail(400, "path is required");
  using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);
  const blob = await artifact.readFile({ ref, path });
  if (!blob) throw fail(404, "File not found");
  const filename = path.split("/").pop() || "file";

  // Git LFS pointers resolve to the stored object, like GitHub's raw view.
  const pointer = blob.size < 1024 && ctx.url.searchParams.get("lfs") !== "0" ? lfsPointer(new Uint8Array(await blob.arrayBuffer())) : null;
  if (pointer && await hasLfsObject(ctx, pointer.oid)) {
    const object = await ctx.env.STORAGE.get(`lfs/${pointer.oid}`);
    if (object) {
      const image = /\.(png|jpe?g|gif|webp|avif)$/i.exec(filename);
      const contentType = image ? `image/${image[1].toLowerCase().replace("jpg", "jpeg")}` : "application/octet-stream";
      return new Response(object.body, { headers: rawHeaders(contentType, object.size, filename, ref) });
    }
  }

  const sniff = new Uint8Array(await blob.slice(0, 8000).arrayBuffer());
  let contentType = blob.type || "application/octet-stream";
  if (!INLINE_TYPES.test(contentType)) {
    contentType = isBinary(sniff) ? "application/octet-stream" : "text/plain; charset=utf-8";
  }
  return new Response(blob.stream(), { headers: rawHeaders(contentType, blob.size, filename, ref) });
}

function rawHeaders(contentType: string, size: number, filename: string, ref: string): HeadersInit {
  return {
    "content-type": contentType,
    "content-length": String(size),
    "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    "x-content-type-options": "nosniff",
    "content-disposition": `${contentType === "application/octet-stream" ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(filename)}`,
    "cache-control": SHA_PATTERN.test(ref) ? "private, max-age=86400, immutable" : "private, no-cache",
  };
}

export async function listCommits(ctx: RepoContext): Promise<Response> {
  const ref = refParam(ctx);
  const { page, perPage, offset } = pageParams(ctx.url, 30, 100);
  using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);
  const commits = await artifact.log({ ref, limit: perPage + 1, offset });
  return json({
    ref,
    page,
    commits: commits.slice(0, perPage).map(commitJson),
    hasMore: commits.length > perPage,
  });
}

export async function getCommit(ctx: RepoContext, sha: string): Promise<Response> {
  if (!SHA_PATTERN.test(sha)) throw fail(404, "Unknown commit");
  using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);
  const commit = await artifact.readCommit(sha).catch(() => null);
  if (!commit) throw fail(404, "Unknown commit");
  const parent = commit.parents[0] ? await artifact.readCommit(commit.parents[0]) : null;
  const changes = await diffTrees(artifact, parent?.treeHash ?? null, commit.treeHash);
  const patches = await patchFiles(artifact, changes.files);
  return json({
    commit: commitJson(commit),
    files: patches.files,
    truncated: changes.truncated || patches.truncated,
  });
}

/** base...head comparison, as used when opening a pull request. */
export async function compare(ctx: RepoContext): Promise<Response> {
  const base = ctx.url.searchParams.get("base") || "";
  const head = ctx.url.searchParams.get("head") || "";
  if (!base || !head) throw fail(400, "base and head are required");
  using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);
  const [baseCommit, headCommit] = await Promise.all([resolveCommit(artifact, base), resolveCommit(artifact, head)]);
  return json(await comparison(artifact, baseCommit.hash, headCommit.hash));
}

export async function comparison(artifact: ArtifactsRepo, baseSha: string, headSha: string) {
  let ancestor: string | null;
  try {
    ancestor = await mergeBase(artifact, baseSha, headSha);
  } catch (error) {
    if (error instanceof HistoryLimitError) throw fail(422, "These branches have diverged too far to compare");
    throw error;
  }
  const ancestorCommit = ancestor ? await artifact.readCommit(ancestor) : null;
  const headCommit = await artifact.readCommit(headSha);
  const [history, changes] = await Promise.all([
    commitsSince(artifact, headSha, ancestor),
    diffTrees(artifact, ancestorCommit?.treeHash ?? null, headCommit!.treeHash),
  ]);
  const patches = await patchFiles(artifact, changes.files);
  return {
    base: baseSha,
    head: headSha,
    mergeBase: ancestor,
    status: ancestor === headSha ? "behind" : ancestor === baseSha ? "ahead" : "diverged",
    commits: history.commits.map(commitJson),
    commitsTruncated: history.truncated,
    files: patches.files,
    truncated: changes.truncated || patches.truncated,
  };
}

export { commitJson };

// File history, blame and archives.

/** GET /history?ref=&path=[&cursor=sha&cursorPath=] — commits that changed one file, following renames. */
export async function getFileHistory(ctx: RepoContext): Promise<Response> {
  const path = normalizePath(ctx.url.searchParams.get("path") || "");
  if (!path) throw fail(400, "path is required");
  const cursor = ctx.url.searchParams.get("cursor");
  const cursorPath = ctx.url.searchParams.get("cursorPath");
  using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);
  const start = cursor && SHA_PATTERN.test(cursor) ? cursor : (await resolveCommit(artifact, refParam(ctx))).hash;
  const history = await fileHistory(artifact, start, cursor && cursorPath ? normalizePath(cursorPath) : path, { limit: 30 });
  return json({
    path,
    commits: history.commits.map((entry) => ({
      ...commitJson(entry.commit),
      path: entry.path,
      previousPath: entry.previousPath,
      status: !entry.previousBlob ? "added" : entry.previousPath && entry.previousPath !== entry.path ? "renamed" : "modified",
    })),
    next: history.next ? { cursor: history.next.sha, cursorPath: history.next.path } : null,
  });
}

/** GET /blame?ref=&path= — line ranges attributed to the commits that introduced them. */
export async function getBlame(ctx: RepoContext): Promise<Response> {
  const path = normalizePath(ctx.url.searchParams.get("path") || "");
  if (!path) throw fail(400, "path is required");
  using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);
  const head = await resolveCommit(artifact, refParam(ctx));
  const result = await blame(artifact, head.hash, path);
  if (!result) throw fail(422, "Blame is only available for text files up to 512 KiB");
  return json({
    ref: refParam(ctx),
    commit: head.hash,
    path,
    lines: result.lines,
    complete: result.complete,
    ranges: result.ranges,
    commits: Object.fromEntries(Object.entries(result.commits).map(([sha, commit]) => [sha, commitJson(commit)])),
  });
}

/** GET /archive?ref=&format=zip|tar.gz — a snapshot of the tree, like GitHub's "Download ZIP". */
export async function getArchive(ctx: RepoContext): Promise<Response> {
  const format = (ctx.url.searchParams.get("format") || "zip") as ArchiveFormat;
  if (format !== "zip" && format !== "tar.gz") throw fail(400, "format must be zip or tar.gz");
  const ref = refParam(ctx);
  // Not `using`: the archive streams after this handler returns.
  const artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);
  const commit = await resolveCommit(artifact, ref);
  const label = (SHA_PATTERN.test(ref) ? ref.slice(0, 12) : ref).replace(/[^A-Za-z0-9._-]+/g, "-");
  const root = `${ctx.repo.name}-${label}`;
  const stream = archiveStream(artifact, commit.treeHash, format, root, new Date(commit.committedAt * 1000));
  return new Response(stream, {
    headers: {
      "content-type": format === "zip" ? "application/zip" : "application/gzip",
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(`${root}.${format}`)}`,
      "cache-control": SHA_PATTERN.test(ref) ? "private, max-age=86400, immutable" : "private, no-cache",
      "x-commit": commit.hash,
    },
  });
}

// Writes from the web UI and the API: branches and commits without a clone.

const COMMITTER = { name: "git.inds.space", email: "noreply@inds.space" };
const MAX_FILE_WRITE = 10 * 1024 * 1024;

function authorOf(principal: AuthPrincipal) {
  const name = displayName(principal);
  if (principal.authType === "repo_token") return { name, email: `${name}@agents.noreply.inds.space` };
  return { name, email: principal.email || `${principal.id}@users.noreply.inds.space` };
}

function requireBranchWrite(ctx: RepoContext, branch: string): AuthPrincipal {
  const principal = requirePermission(ctx, "write");
  requireArea(ctx, "code");
  if (principal.token?.kind === "deploy_key") throw fail(403, "Deploy keys can only use Git");
  if (!isValidBranchName(branch)) throw fail(400, "Invalid branch name");
  if (!canPushBranch(principal, branch)) throw fail(403, `This credential may not update ${branch}`);
  return principal;
}

/** POST /branches {name, from} */
export async function createBranch(ctx: RepoContext): Promise<Response> {
  const body = await readJson<{ name: string; from: string }>(ctx.request);
  const name = text(body.name, "name", 200, { required: true });
  const principal = requireBranchWrite(ctx, name);
  const remote = await openRemote(ctx.env, ctx.repo, "write");
  const before = await listRefs(remote);
  if (before.refs.has(branchRef(name))) throw fail(409, `Branch '${name}' already exists`);
  using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);
  const from = await resolveCommit(artifact, text(body.from, "from", 250) || ctx.repo.default_branch);
  const result = await pushRefs(remote, [{ ref: branchRef(name), old: ZERO_SHA, new: from.hash }], await emptyPack());
  if (!result.ok) throw fail(409, "Branch could not be created", { reason: result.unpackError ?? result.refs.get(branchRef(name)) });
  ctx.exec.waitUntil(afterPush(ctx.env, ctx.exec, ctx.repo, before, principal).catch((error) => console.error("post-push failed", error)));
  return json({ name, sha: from.hash }, { status: 201 });
}

interface ChangeInput {
  path?: unknown;
  content?: unknown;
  encoding?: unknown;
  delete?: unknown;
  executable?: unknown;
}

function decodeChange(input: ChangeInput): FileChange {
  const path = normalizePath(text(input.path, "path", 1000, { required: true }));
  if (!path) throw fail(400, "path is required");
  if (input.delete === true) return { path, content: null };
  if (typeof input.content !== "string") throw fail(400, `content is required for ${path} (or set delete: true)`);
  let content: Uint8Array;
  if (input.encoding === "base64") {
    try {
      content = Uint8Array.from(atob(input.content), (char) => char.charCodeAt(0));
    } catch {
      throw fail(400, `content of ${path} is not valid base64`);
    }
  } else {
    content = new TextEncoder().encode(input.content);
  }
  if (content.length > MAX_FILE_WRITE) throw fail(413, `${path} is larger than 10 MiB; push it with Git (or Git LFS)`);
  return { path, content, mode: input.executable === true ? "100755" : input.executable === false ? "100644" : undefined };
}

/**
 * Commit file changes to a branch. `startFrom` creates the branch first;
 * `expectedHead` guards against overwriting commits pushed meanwhile.
 */
async function commitToBranch(ctx: RepoContext, options: {
  branch: string;
  message: string;
  changes: FileChange[];
  expectedHead?: string | null;
  startFrom?: string | null;
  checkBlob?: { path: string; sha: string | null } | null;
}) {
  const principal = requireBranchWrite(ctx, options.branch);
  const remote = await openRemote(ctx.env, ctx.repo, "write");
  const before = await listRefs(remote);
  const ref = branchRef(options.branch);
  let parent = before.refs.get(ref) ?? null;
  using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);

  if (!parent && options.startFrom) {
    parent = (await resolveCommit(artifact, options.startFrom)).hash;
  } else if (!parent && [...before.refs.keys()].some((name) => name.startsWith("refs/heads/"))) {
    throw fail(404, `Unknown branch '${options.branch}'`);
  }
  const current = before.refs.get(ref) ?? null;
  if (options.expectedHead && options.expectedHead !== current) {
    throw fail(409, `${options.branch} has moved; reload and try again`, { head: current });
  }

  const parentCommit = parent ? await artifact.readCommit(parent) : null;
  if (options.checkBlob) {
    const existing = parentCommit ? await resolvePath(artifact, parentCommit.treeHash, options.checkBlob.path) : null;
    const existingSha = existing && existing.type !== "tree" ? existing.hash : null;
    if (existing?.type === "tree") throw fail(409, `${options.checkBlob.path} is a directory`);
    if (existingSha !== options.checkBlob.sha) {
      throw fail(409, existingSha
        ? `${options.checkBlob.path} changed since you opened it (or sha is missing); pass its current sha`
        : `${options.checkBlob.path} does not exist on ${options.branch}`, { sha: existingSha });
    }
  }

  let applied;
  try {
    applied = await applyChanges(artifact, parentCommit?.treeHash ?? null, options.changes);
  } catch (error) {
    if (error instanceof TreeEditError) throw fail(422, error.message);
    throw error;
  }
  if (parentCommit && applied.tree === parentCommit.treeHash) throw fail(422, "These changes do not modify any files");
  const commit = await buildCommit({
    tree: applied.tree,
    parents: parent ? [parent] : [],
    author: authorOf(principal),
    committer: COMMITTER,
    message: options.message,
    objects: applied.objects,
  });
  const pushed = await pushRefs(remote, [{ ref, old: current ?? ZERO_SHA, new: commit.sha }], commit.pack);
  if (!pushed.ok) throw fail(409, `${options.branch} moved while committing; try again`, { reason: pushed.unpackError ?? pushed.refs.get(ref) });
  ctx.exec.waitUntil(afterPush(ctx.env, ctx.exec, ctx.repo, before, principal).catch((error) => console.error("post-push failed", error)));
  return { sha: commit.sha, branch: options.branch, parent };
}

function messageOf(value: unknown, fallback: string): string {
  const message = text(value, "message", 65536).trim();
  return message || fallback;
}

/** PUT /contents {path, content, encoding?, message?, branch?, sha?, newBranch?} — create or update one file. */
export async function putContents(ctx: RepoContext): Promise<Response> {
  const body = await readJson<ChangeInput & { message: string; branch: string; sha: string; newBranch: string }>(ctx.request, 14 * 1024 * 1024);
  const change = decodeChange(body);
  const base = text(body.branch, "branch", 200) || ctx.repo.default_branch;
  const target = text(body.newBranch, "newBranch", 200) || base;
  const sha = typeof body.sha === "string" && body.sha ? body.sha : null;
  const result = await commitToBranch(ctx, {
    branch: target,
    startFrom: target !== base ? base : null,
    message: messageOf(body.message, `${sha ? "Update" : "Create"} ${change.path}`),
    changes: [change],
    checkBlob: { path: change.path, sha },
  });
  return json({ commit: result.sha, branch: result.branch, path: change.path }, { status: sha ? 200 : 201 });
}

/** DELETE /contents {path, sha, message?, branch?} */
export async function deleteContents(ctx: RepoContext): Promise<Response> {
  const body = await readJson<{ path: string; sha: string; message: string; branch: string }>(ctx.request);
  const path = normalizePath(text(body.path, "path", 1000, { required: true }));
  const sha = text(body.sha, "sha", 40, { required: true });
  const branch = text(body.branch, "branch", 200) || ctx.repo.default_branch;
  const result = await commitToBranch(ctx, {
    branch,
    message: messageOf(body.message, `Delete ${path}`),
    changes: [{ path, content: null }],
    checkBlob: { path, sha },
  });
  return json({ commit: result.sha, branch: result.branch, path });
}

/**
 * POST /commits {branch, message, changes: [{path, content, encoding?, delete?, executable?}], expectedHeadSha?, startFrom?}
 * Several files in one commit — how agents and multi-file web edits commit without Git.
 */
export async function createCommit(ctx: RepoContext): Promise<Response> {
  const body = await readJson<{ branch: string; message: string; changes: ChangeInput[]; expectedHeadSha: string; startFrom: string }>(ctx.request, 60 * 1024 * 1024);
  const branch = text(body.branch, "branch", 200) || ctx.repo.default_branch;
  if (!Array.isArray(body.changes) || !body.changes.length) throw fail(400, "changes must be a non-empty list");
  if (body.changes.length > 500) throw fail(400, "At most 500 file changes per commit");
  const changes = body.changes.map(decodeChange);
  if (new Set(changes.map((change) => change.path)).size !== changes.length) throw fail(400, "Each path may appear once");
  const message = text(body.message, "message", 65536, { required: true });
  const result = await commitToBranch(ctx, {
    branch,
    message,
    changes,
    expectedHead: typeof body.expectedHeadSha === "string" ? body.expectedHeadSha : null,
    startFrom: typeof body.startFrom === "string" ? body.startFrom : null,
  });
  return json({ commit: result.sha, branch: result.branch, parent: result.parent }, { status: 201 });
}
