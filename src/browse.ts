import { requirePermission } from "./auth.ts";
import {
  branchRef,
  normalizePath,
  openRemote,
  readRefs,
  resolveCommit,
  resolvePath,
  SHA_PATTERN,
  shortRefName,
} from "./artifacts.ts";
import { isBinary } from "./diff.ts";
import { listRefs, pushRefs } from "./gitproto.ts";
import { commitsSince, diffTrees, HistoryLimitError, mergeBase, patchFiles } from "./history.ts";
import { fail, json, noContent, pageParams } from "./http.ts";
import { ZERO_SHA } from "./objects.ts";
import type { RepoContext } from "./types.ts";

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
  requirePermission(ctx, "write");
  const name = ctx.url.searchParams.get("name") || "";
  const remote = await openRemote(ctx.env, ctx.repo, "write");
  const refs = await listRefs(remote);
  const sha = refs.refs.get(branchRef(name));
  if (!sha) throw fail(404, "Unknown branch");
  if (name === effectiveDefaultBranch(ctx, refs)) throw fail(409, "The default branch cannot be deleted");

  const result = await pushRefs(remote, [{ ref: branchRef(name), old: sha, new: ZERO_SHA }], null);
  if (!result.ok) throw fail(409, "Branch could not be deleted", { reason: result.unpackError ?? result.refs.get(branchRef(name)) });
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
  return json({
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

  const sniff = new Uint8Array(await blob.slice(0, 8000).arrayBuffer());
  let contentType = blob.type || "application/octet-stream";
  if (!INLINE_TYPES.test(contentType)) {
    contentType = isBinary(sniff) ? "application/octet-stream" : "text/plain; charset=utf-8";
  }
  const filename = path.split("/").pop() || "file";
  return new Response(blob.stream(), {
    headers: {
      "content-type": contentType,
      "content-length": String(blob.size),
      "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      "x-content-type-options": "nosniff",
      "content-disposition": `${contentType === "application/octet-stream" ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "cache-control": SHA_PATTERN.test(ref) ? "private, max-age=86400, immutable" : "private, no-cache",
    },
  });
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
