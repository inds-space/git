import { isBinary, matchLines, splitLines } from "./diff.ts";
import { diffTrees, type ObjectReader } from "./history.ts";

// Per-file history and blame along the first-parent chain, like
// `git log --first-parent --follow -- <path>` and `git blame --first-parent`.

/** Tree reads repeat heavily across neighbouring commits; cache them per request. */
export function cachingReader(reader: ObjectReader): ObjectReader {
  const trees = new Map<string, Promise<ArtifactsTreeEntry[] | null>>();
  const commits = new Map<string, Promise<ArtifactsCommitMetadata | null>>();
  return {
    readTree: (hash) => {
      if (!trees.has(hash)) trees.set(hash, reader.readTree(hash));
      return trees.get(hash)!;
    },
    readCommit: (hash) => {
      if (!commits.has(hash)) commits.set(hash, reader.readCommit(hash));
      return commits.get(hash)!;
    },
    readBlob: (hash) => reader.readBlob(hash),
    log: async (options) => {
      const chain = await reader.log(options);
      for (const commit of chain) if (!commits.has(commit.hash)) commits.set(commit.hash, Promise.resolve(commit));
      return chain;
    },
  };
}

async function entryAt(reader: ObjectReader, tree: string, path: string): Promise<ArtifactsTreeEntry | null> {
  const parts = path.split("/");
  let current = tree;
  for (let i = 0; i < parts.length; i += 1) {
    const entries = await reader.readTree(current);
    const entry = entries?.find((candidate) => candidate.name === parts[i]);
    if (!entry) return null;
    if (i === parts.length - 1) return entry;
    if (entry.type !== "tree") return null;
    current = entry.hash;
  }
  return null;
}

/** Changes in one commit restricted to deletions, for finding where an added file came from. */
async function renameSource(reader: ObjectReader, parentTree: string, tree: string, path: string, hash: string): Promise<string | null> {
  const changes = await diffTrees(reader, parentTree, tree, 500);
  const renamed = changes.files.find((change) => change.status === "renamed" && change.path === path && change.newHash === hash);
  return renamed?.oldPath ?? null;
}

export interface FileCommit {
  commit: ArtifactsCommitMetadata;
  /** Path of the file in this commit (differs from the requested path before a rename). */
  path: string;
  /** Blob of the file in this commit, or null when the commit deleted it. */
  blob: string | null;
  /** Blob before this commit, null when the commit added it. */
  previousBlob: string | null;
  previousPath: string | null;
}

/**
 * Commits that changed `path`, newest first, starting at `head`. Scans at most
 * `scanLimit` first-parent commits; `next` resumes the walk.
 */
export async function fileHistory(
  source: ObjectReader,
  head: string,
  path: string,
  options: { limit?: number; scanLimit?: number } = {}
): Promise<{ commits: FileCommit[]; next: { sha: string; path: string } | null }> {
  const reader = cachingReader(source);
  const limit = options.limit ?? 30;
  const scanLimit = options.scanLimit ?? 400;
  const found: FileCommit[] = [];
  let currentPath = path;
  let cursor: string | null = head;
  let scanned = 0;

  while (cursor && scanned < scanLimit && found.length < limit) {
    const batch = await reader.log({ ref: cursor, limit: Math.min(100, scanLimit - scanned) });
    if (!batch.length) break;
    cursor = null;
    for (let i = 0; i < batch.length; i += 1) {
      const commit = batch[i];
      scanned += 1;
      const now = await entryAt(reader, commit.treeHash, currentPath);
      if (!now) return { commits: found, next: null };

      const parentSha = commit.parents[0] ?? null;
      const parent = parentSha ? (batch[i + 1]?.hash === parentSha ? batch[i + 1] : await reader.readCommit(parentSha)) : null;
      let previousPath: string | null = currentPath;
      let before = parent ? await entryAt(reader, parent.treeHash, currentPath) : null;
      if (!before && parent) {
        previousPath = await renameSource(reader, parent.treeHash, commit.treeHash, currentPath, now.hash);
        before = previousPath ? await entryAt(reader, parent.treeHash, previousPath) : null;
      }
      if (!before) previousPath = null;

      if (now.hash !== before?.hash || previousPath !== currentPath) {
        found.push({ commit, path: currentPath, blob: now.hash, previousBlob: before?.hash ?? null, previousPath });
      }
      // Added here without a rename source, or the root commit: history ends.
      if (!before || !parentSha || !previousPath) return { commits: found, next: null };
      currentPath = previousPath;
      if (found.length >= limit || scanned >= scanLimit) return { commits: found, next: { sha: parentSha, path: currentPath } };
      if (i === batch.length - 1) cursor = parentSha;
    }
  }
  return { commits: found, next: cursor ? { sha: cursor, path: currentPath } : null };
}

export interface BlameRange {
  /** First line, 1-based, in the blamed file. */
  start: number;
  count: number;
  commit: string;
  /** Path of the file in that commit. */
  path: string;
}

async function blobLines(reader: ObjectReader, hash: string | null): Promise<string[] | null> {
  if (!hash) return [];
  const blob = await reader.readBlob(hash);
  if (!blob || blob.size > 512 * 1024) return null;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (isBinary(bytes)) return null;
  return splitLines(new TextDecoder().decode(bytes));
}

/**
 * Attribute every line of `path` at `head` to the first-parent commit that
 * introduced it. Lines older than the scanned history are attributed to the
 * oldest commit examined, and `complete` is false.
 */
export async function blame(
  source: ObjectReader,
  head: string,
  path: string,
  options: { scanLimit?: number; maxCommits?: number } = {}
): Promise<{ ranges: BlameRange[]; commits: Record<string, ArtifactsCommitMetadata>; lines: number; complete: boolean } | null> {
  const reader = cachingReader(source);
  const headCommit = await reader.readCommit(head);
  if (!headCommit) return null;
  const entry = await entryAt(reader, headCommit.treeHash, path);
  if (!entry || entry.type === "tree") return null;
  const finalLines = await blobLines(reader, entry.hash);
  if (!finalLines) return null;

  const owner: Array<{ commit: string; path: string } | null> = finalLines.map(() => null);
  // Maps line index in the version being examined -> line index in the final file.
  let mapping = finalLines.map((_, index) => index);
  let remaining = finalLines.length;
  const commits: Record<string, ArtifactsCommitMetadata> = {};
  let complete = true;
  let oldest: { commit: string; path: string } | null = null;

  let next: { sha: string; path: string } | null = { sha: head, path };
  let examined = 0;
  const maxCommits = options.maxCommits ?? 200;
  while (next && remaining > 0 && examined < maxCommits) {
    const page = await fileHistory(reader, next.sha, next.path, { limit: 30, scanLimit: options.scanLimit ?? 400 });
    for (const change of page.commits) {
      examined += 1;
      commits[change.commit.hash] = change.commit;
      oldest = { commit: change.commit.hash, path: change.path };
      const current = await blobLines(reader, change.blob);
      const previous = await blobLines(reader, change.previousBlob);
      if (!current || !previous) {
        complete = false;
        break;
      }
      const matches = matchLines(previous, current, 3000);
      if (!matches) {
        complete = false;
        break;
      }
      const kept = new Map<number, number>(matches.map(([before, after]) => [after, before]));
      const nextMapping: number[] = new Array(previous.length).fill(-1);
      for (let line = 0; line < mapping.length; line += 1) {
        const finalIndex = mapping[line];
        if (finalIndex < 0 || owner[finalIndex]) continue;
        const before = kept.get(line);
        if (before === undefined) {
          owner[finalIndex] = { commit: change.commit.hash, path: change.path };
          remaining -= 1;
        } else {
          nextMapping[before] = finalIndex;
        }
      }
      mapping = nextMapping;
      if (remaining === 0 || examined >= maxCommits) break;
    }
    next = page.next;
    if (!page.commits.length) break;
  }

  if (remaining > 0) {
    complete = false;
    for (let index = 0; index < owner.length; index += 1) if (!owner[index] && oldest) owner[index] = oldest;
  }

  const ranges: BlameRange[] = [];
  for (let index = 0; index < owner.length; index += 1) {
    const current = owner[index];
    if (!current) continue;
    const last = ranges[ranges.length - 1];
    if (last && last.commit === current.commit && last.start + last.count === index + 1) last.count += 1;
    else ranges.push({ start: index + 1, count: 1, commit: current.commit, path: current.path });
  }
  return { ranges, commits, lines: finalLines.length, complete };
}
