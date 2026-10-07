import { isBinary, merge3 } from "./diff.ts";
import { HistoryLimitError, mergeBase, type ObjectReader } from "./history.ts";
import {
  buildPack,
  EMPTY_TREE_SHA,
  hashObject,
  parseTree,
  serializeCommit,
  serializeTree,
  type GitObject,
  type Identity,
} from "./objects.ts";

const MAX_MERGE_FILE_BYTES = 1024 * 1024;

export interface TreeMergeResult {
  tree: string;
  objects: GitObject[];
  conflicts: string[];
}

type Entry = ArtifactsTreeEntry | undefined;

function sameEntry(a: Entry, b: Entry): boolean {
  if (!a || !b) return a === b;
  return a.hash === b.hash && a.mode === b.mode;
}

async function readBlobText(reader: ObjectReader, entry: Entry): Promise<string | null> {
  if (!entry) return "";
  const blob = await reader.readBlob(entry.hash);
  if (!blob || blob.size > MAX_MERGE_FILE_BYTES) return null;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (isBinary(bytes)) return null;
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/**
 * Three-way merge of trees. Directories merge recursively; files changed on
 * both sides are merged line by line. Anything else changed on both sides is
 * reported as a conflict.
 */
export async function mergeTrees(
  reader: ObjectReader,
  base: string | null,
  ours: string,
  theirs: string
): Promise<TreeMergeResult> {
  const objects: GitObject[] = [];
  const conflicts: string[] = [];

  const merge = async (b: string | null, o: string | null, t: string | null, prefix: string): Promise<string | null> => {
    if (o === t) return o;
    if (b === o) return t;
    if (b === t) return o;

    const read = async (hash: string | null) => (hash ? (await reader.readTree(hash)) ?? [] : []);
    const [baseEntries, ourEntries, theirEntries] = await Promise.all([read(b), read(o), read(t)]);
    const byName = (entries: ArtifactsTreeEntry[]) => new Map(entries.map((entry) => [entry.name, entry]));
    const baseMap = byName(baseEntries);
    const ourMap = byName(ourEntries);
    const theirMap = byName(theirEntries);
    const names = new Set([...baseMap.keys(), ...ourMap.keys(), ...theirMap.keys()]);
    const result: Array<{ name: string; mode: string; hash: string }> = [];

    for (const name of [...names].sort()) {
      const eb = baseMap.get(name);
      const eo = ourMap.get(name);
      const et = theirMap.get(name);
      const path = prefix + name;
      let chosen: Entry;

      if (sameEntry(eo, et)) chosen = eo;
      else if (sameEntry(eb, eo)) chosen = et;
      else if (sameEntry(eb, et)) chosen = eo;
      else if (eo?.type === "tree" && et?.type === "tree" && (!eb || eb.type === "tree")) {
        const merged = await merge(eb?.hash ?? null, eo.hash, et.hash, path + "/");
        if (merged) result.push({ name, mode: "40000", hash: merged });
        continue;
      } else if (
        eo && et &&
        eo.type !== "tree" && et.type !== "tree" && eo.type !== "gitlink" && et.type !== "gitlink" &&
        (!eb || (eb.type !== "tree" && eb.type !== "gitlink"))
      ) {
        const mode = eb && eo.mode === eb.mode ? et.mode : eo.mode;
        if (eo.mode !== et.mode && eb && eo.mode !== eb.mode && et.mode !== eb.mode) {
          conflicts.push(path);
          continue;
        }
        const [baseText, ourText, theirText] = await Promise.all([
          readBlobText(reader, eb), readBlobText(reader, eo), readBlobText(reader, et),
        ]).catch(() => [null, null, null]);
        if (baseText === null || ourText === null || theirText === null) {
          conflicts.push(path);
          continue;
        }
        const merged = merge3(baseText, ourText, theirText);
        if (!merged.ok) {
          conflicts.push(path);
          continue;
        }
        const blob: GitObject = { type: "blob", body: new TextEncoder().encode(merged.text) };
        const hash = await hashObject(blob);
        objects.push(blob);
        result.push({ name, mode, hash });
        continue;
      } else {
        // modify/delete, file/directory, or submodule conflicts
        conflicts.push(path);
        continue;
      }

      if (chosen) result.push({ name, mode: chosen.mode, hash: chosen.hash });
    }

    if (!result.length) return null;
    const tree: GitObject = { type: "tree", body: serializeTree(result) };
    objects.push(tree);
    return hashObject(tree);
  };

  const tree = (await merge(base, ours, theirs, "")) ?? EMPTY_TREE_SHA;
  if (tree === EMPTY_TREE_SHA) objects.push({ type: "tree", body: new Uint8Array() });
  return { tree, objects, conflicts };
}

export type MergeMethod = "merge" | "squash";

export type MergePlan =
  | { status: "up_to_date" }
  | { status: "conflict"; conflicts: string[]; mergeBase: string | null }
  | { status: "too_large" }
  | { status: "clean"; mergeBase: string | null; tree: string; objects: GitObject[]; fastForward: boolean };

/** Work out the merged tree of `head` into `base` without writing anything. */
export async function planMerge(reader: ObjectReader, baseSha: string, headSha: string): Promise<MergePlan> {
  let ancestor: string | null;
  try {
    ancestor = await mergeBase(reader, baseSha, headSha);
  } catch (error) {
    if (error instanceof HistoryLimitError) return { status: "too_large" };
    throw error;
  }
  if (ancestor === headSha) return { status: "up_to_date" };

  const [baseCommit, headCommit, ancestorCommit] = await Promise.all([
    reader.readCommit(baseSha),
    reader.readCommit(headSha),
    ancestor ? reader.readCommit(ancestor) : null,
  ]);
  if (!baseCommit || !headCommit) throw new Error("branch tip is missing");

  if (ancestor === baseSha) {
    return { status: "clean", mergeBase: ancestor, tree: headCommit.treeHash, objects: [], fastForward: true };
  }

  const merged = await mergeTrees(reader, ancestorCommit?.treeHash ?? null, baseCommit.treeHash, headCommit.treeHash);
  if (merged.conflicts.length) return { status: "conflict", conflicts: merged.conflicts, mergeBase: ancestor };
  return { status: "clean", mergeBase: ancestor, tree: merged.tree, objects: merged.objects, fastForward: false };
}

export interface MergeCommit {
  sha: string;
  pack: Uint8Array;
}

/** Build the merge (two parents) or squash (one parent) commit and the pack to push. */
export async function buildMergeCommit(options: {
  plan: Extract<MergePlan, { status: "clean" }>;
  method: MergeMethod;
  baseSha: string;
  headSha: string;
  author: Identity;
  committer: Identity;
  message: string;
  time?: number;
}): Promise<MergeCommit> {
  const commit: GitObject = {
    type: "commit",
    body: serializeCommit({
      tree: options.plan.tree,
      parents: options.method === "merge" ? [options.baseSha, options.headSha] : [options.baseSha],
      author: options.author,
      committer: options.committer,
      time: options.time ?? Math.floor(Date.now() / 1000),
      message: options.message,
    }),
  };
  const sha = await hashObject(commit);
  const pack = await buildPack([...options.plan.objects, commit]);
  return { sha, pack };
}

export type RebaseResult =
  | { status: "clean"; sha: string; pack: Uint8Array; commits: number }
  | { status: "conflict"; commit: string; conflicts: string[] }
  | { status: "unsupported"; reason: string };

/**
 * Replay head's commits since the merge base onto base, one by one, keeping
 * each commit's author, date and message. History with merge commits is not
 * rebased.
 */
export async function rebaseCommits(options: {
  reader: ObjectReader;
  baseSha: string;
  headSha: string;
  mergeBase: string | null;
  committer: Identity;
  time?: number;
  maxCommits?: number;
}): Promise<RebaseResult> {
  const { reader } = options;
  const chain = await reader.log({ ref: options.headSha, limit: (options.maxCommits ?? 250) + 1 });
  const stop = options.mergeBase ? chain.findIndex((commit) => commit.hash === options.mergeBase) : chain.length;
  if (stop < 0) return { status: "unsupported", reason: "too many commits to rebase" };
  const commits = chain.slice(0, stop).reverse();
  if (!commits.length) return { status: "unsupported", reason: "nothing to rebase" };
  if (commits.some((commit) => commit.parents.length > 1)) {
    return { status: "unsupported", reason: "the branch contains merge commits" };
  }

  // Later commits merge against trees written by earlier ones, which exist
  // only in memory until the pack is pushed.
  const written = new Map<string, GitObject>();
  const overlay: ObjectReader = {
    ...reader,
    readTree: async (hash) => {
      const object = written.get(hash);
      return object ? parseTree(object.body) : reader.readTree(hash);
    },
    readBlob: async (hash) => {
      const object = written.get(hash);
      return object ? new Blob([new Uint8Array(object.body)]) : reader.readBlob(hash);
    },
    readCommit: (hash) => reader.readCommit(hash),
    log: (opts) => reader.log(opts),
  };

  const baseCommit = await reader.readCommit(options.baseSha);
  if (!baseCommit) throw new Error("base commit is missing");
  let tip = options.baseSha;
  let tipTree = baseCommit.treeHash;
  const objects: GitObject[] = [];
  const time = options.time ?? Math.floor(Date.now() / 1000);

  for (const commit of commits) {
    const parent = commit.parents[0] ? await reader.readCommit(commit.parents[0]) : null;
    const merged = await mergeTrees(overlay, parent?.treeHash ?? null, tipTree, commit.treeHash);
    if (merged.conflicts.length) return { status: "conflict", commit: commit.hash, conflicts: merged.conflicts };
    objects.push(...merged.objects);
    for (const object of merged.objects) written.set(await hashObject(object), object);
    const replayed: GitObject = {
      type: "commit",
      body: serializeCommit({
        tree: merged.tree,
        parents: [tip],
        author: commit.author,
        authorTime: commit.authoredAt,
        committer: options.committer,
        time,
        message: commit.message,
      }),
    };
    objects.push(replayed);
    tip = await hashObject(replayed);
    tipTree = merged.tree;
  }
  return { status: "clean", sha: tip, pack: await buildPack(objects), commits: commits.length };
}
