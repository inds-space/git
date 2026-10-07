import { diffLines, isBinary, type Hunk } from "./diff.ts";

/** Subset of an Artifacts repo handle used for history walks; lets tests pass a fake. */
export type ObjectReader = Pick<ArtifactsRepo, "readCommit" | "readTree" | "readBlob" | "log">;

export class CommitCache {
  private readonly reader: ObjectReader;
  private commits = new Map<string, ArtifactsCommitMetadata>();
  reads = 0;

  constructor(reader: ObjectReader) {
    this.reader = reader;
  }

  /** Load a first-parent chain in one call; cheap way to warm the cache. */
  async prefetch(sha: string, limit = 100): Promise<void> {
    const chain = await this.reader.log({ ref: sha, limit }).catch(() => []);
    for (const commit of chain) this.commits.set(commit.hash, commit);
  }

  async get(sha: string): Promise<ArtifactsCommitMetadata | null> {
    const cached = this.commits.get(sha);
    if (cached) return cached;
    this.reads += 1;
    const commit = await this.reader.readCommit(sha);
    if (commit) this.commits.set(sha, commit);
    return commit;
  }
}

export class HistoryLimitError extends Error {}

/**
 * Best common ancestor of two commits. Walks both histories newest-first,
 * painting commits reachable from each side, and returns the first commit
 * reachable from both. Throws HistoryLimitError when the walk gets too large.
 */
export async function mergeBase(
  reader: ObjectReader,
  a: string,
  b: string,
  budget = 5000,
  cache = new CommitCache(reader)
): Promise<string | null> {
  if (a === b) return a;
  await Promise.all([cache.prefetch(a), cache.prefetch(b)]);

  const flags = new Map<string, number>([[a, 1], [b, 2]]);
  const processed = new Map<string, number>();
  const queue: ArtifactsCommitMetadata[] = [];
  const push = async (sha: string) => {
    const commit = await cache.get(sha);
    if (commit) queue.push(commit);
  };
  await Promise.all([push(a), push(b)]);

  let steps = 0;
  while (queue.length) {
    if (++steps > budget) throw new HistoryLimitError("history walk exceeded budget");
    // Newest first. Queues stay small, so a linear scan beats a heap in practice.
    let newest = 0;
    for (let i = 1; i < queue.length; i += 1) {
      if (queue[i].committedAt > queue[newest].committedAt) newest = i;
    }
    const commit = queue.splice(newest, 1)[0];
    const flag = flags.get(commit.hash) ?? 0;
    if (flag === 3) return commit.hash;
    if (processed.get(commit.hash) === flag) continue;
    processed.set(commit.hash, flag);

    await Promise.all(commit.parents.map(async (parent) => {
      const before = flags.get(parent) ?? 0;
      const after = before | flag;
      if (after === before) return;
      flags.set(parent, after);
      await push(parent);
    }));
  }
  return null;
}

/** Commits on `head`'s first-parent chain back to (excluding) `base`, newest first. */
export async function commitsSince(reader: ObjectReader, head: string, base: string | null, limit = 250) {
  const chain = await reader.log({ ref: head, limit: limit + 1 });
  const stop = base ? chain.findIndex((commit) => commit.hash === base) : -1;
  const commits = stop >= 0 ? chain.slice(0, stop) : chain.slice(0, limit);
  return { commits, truncated: stop < 0 && chain.length > limit };
}

export interface FileChange {
  path: string;
  status: "added" | "deleted" | "modified";
  oldMode: string | null;
  newMode: string | null;
  oldHash: string | null;
  newHash: string | null;
}

export async function diffTrees(
  reader: ObjectReader,
  oldTree: string | null,
  newTree: string | null,
  maxFiles = 3000
): Promise<{ files: FileChange[]; truncated: boolean }> {
  const files: FileChange[] = [];
  let truncated = false;

  const walk = async (oldHash: string | null, newHash: string | null, prefix: string): Promise<void> => {
    if (truncated || oldHash === newHash) return;
    const [oldEntries, newEntries] = await Promise.all([
      oldHash ? reader.readTree(oldHash).then((entries) => entries ?? []) : [],
      newHash ? reader.readTree(newHash).then((entries) => entries ?? []) : [],
    ]);
    const before = new Map(oldEntries.map((entry) => [entry.name, entry]));
    const after = new Map(newEntries.map((entry) => [entry.name, entry]));
    const names = [...new Set([...before.keys(), ...after.keys()])].sort();

    for (const name of names) {
      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }
      const o = before.get(name);
      const n = after.get(name);
      if (o && n && o.hash === n.hash && o.mode === n.mode) continue;
      const path = prefix + name;
      const oTree = o?.type === "tree";
      const nTree = n?.type === "tree";
      if (oTree || nTree) {
        await walk(oTree ? o!.hash : null, nTree ? n!.hash : null, path + "/");
      }
      const oFile = o && !oTree ? o : null;
      const nFile = n && !nTree ? n : null;
      if (oFile || nFile) {
        files.push({
          path,
          status: oFile && nFile ? "modified" : oFile ? "deleted" : "added",
          oldMode: oFile?.mode ?? null,
          newMode: nFile?.mode ?? null,
          oldHash: oFile?.hash ?? null,
          newHash: nFile?.hash ?? null,
        });
      }
    }
  };

  await walk(oldTree, newTree, "");
  return { files, truncated };
}

export interface FilePatch extends FileChange {
  additions: number;
  deletions: number;
  binary: boolean;
  /** Content was not diffed because of size limits. */
  tooLarge: boolean;
  hunks: Hunk[];
}

const MAX_FILE_BYTES = 512 * 1024;

async function readText(reader: ObjectReader, hash: string | null): Promise<{ text: string; binary: boolean; size: number }> {
  if (!hash) return { text: "", binary: false, size: 0 };
  const blob = await reader.readBlob(hash).catch(() => null);
  if (!blob) return { text: "", binary: false, size: 0 };
  if (blob.size > MAX_FILE_BYTES) return { text: "", binary: false, size: blob.size };
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (isBinary(bytes)) return { text: "", binary: true, size: bytes.length };
  return { text: new TextDecoder().decode(bytes), binary: false, size: bytes.length };
}

/** Content diffs for changed files, within a total size budget. */
export async function patchFiles(
  reader: ObjectReader,
  changes: FileChange[],
  options: { maxFiles?: number; maxBytes?: number } = {}
): Promise<{ files: FilePatch[]; truncated: boolean }> {
  const maxFiles = options.maxFiles ?? 300;
  let budget = options.maxBytes ?? 6 * 1024 * 1024;
  const files: FilePatch[] = [];
  let truncated = false;

  for (const change of changes) {
    const patch: FilePatch = { ...change, additions: 0, deletions: 0, binary: false, tooLarge: false, hunks: [] };
    files.push(patch);
    const isGitlink = change.oldMode === "160000" || change.newMode === "160000";
    if (isGitlink) continue;
    if (files.length > maxFiles || budget <= 0) {
      patch.tooLarge = true;
      truncated = true;
      continue;
    }

    const [before, after] = await Promise.all([readText(reader, change.oldHash), readText(reader, change.newHash)]);
    budget -= before.size + after.size;
    if (before.binary || after.binary) {
      patch.binary = true;
      continue;
    }
    if (before.size > MAX_FILE_BYTES || after.size > MAX_FILE_BYTES) {
      patch.tooLarge = true;
      continue;
    }
    const hunks = diffLines(before.text, after.text);
    if (!hunks) {
      patch.tooLarge = true;
      continue;
    }
    patch.hunks = hunks;
    for (const hunk of hunks) {
      for (const line of hunk.lines) {
        if (line.t === "+") patch.additions += 1;
        else if (line.t === "-") patch.deletions += 1;
      }
    }
  }
  return { files, truncated };
}
