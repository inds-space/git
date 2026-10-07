import type { ObjectReader } from "./history.ts";
import {
  buildPack,
  EMPTY_TREE_SHA,
  hashObject,
  serializeCommit,
  serializeTree,
  type GitObject,
  type Identity,
} from "./objects.ts";

// Writes new commits without a checkout: apply file changes to a tree, build
// the commit and the pack that carries the new objects.

export interface FileChange {
  /** Repository-relative path. */
  path: string;
  /** New content, or null to delete the file. */
  content: Uint8Array | null;
  mode?: "100644" | "100755";
}

export class TreeEditError extends Error {}

function splitPath(path: string): string[] {
  const parts = path.split("/").filter(Boolean);
  if (!parts.length || parts.some((part) => part === "." || part === ".." || part === ".git" || part.includes("\0"))) {
    throw new TreeEditError(`invalid path: ${path}`);
  }
  return parts;
}

/** Apply file changes to `baseTree` (null for an empty repository). */
export async function applyChanges(
  reader: Pick<ObjectReader, "readTree">,
  baseTree: string | null,
  changes: FileChange[]
): Promise<{ tree: string; objects: GitObject[] }> {
  const objects: GitObject[] = [];
  type Node = { files: Map<string, FileChange>; dirs: Map<string, Node> };
  const root: Node = { files: new Map(), dirs: new Map() };
  for (const change of changes) {
    const parts = splitPath(change.path);
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.dirs.has(part)) node.dirs.set(part, { files: new Map(), dirs: new Map() });
      node = node.dirs.get(part)!;
    }
    node.files.set(parts[parts.length - 1], change);
  }

  const write = async (treeHash: string | null, node: Node, prefix: string): Promise<string | null> => {
    const existing = treeHash ? (await reader.readTree(treeHash)) ?? [] : [];
    const entries = new Map(existing.map((entry) => [entry.name, { name: entry.name, mode: entry.mode, hash: entry.hash, type: entry.type }]));

    for (const [name, child] of node.dirs) {
      const current = entries.get(name);
      if (current && current.type !== "tree") throw new TreeEditError(`${prefix}${name} is a file, not a directory`);
      const hash = await write(current?.hash ?? null, child, `${prefix}${name}/`);
      if (hash) entries.set(name, { name, mode: "40000", hash, type: "tree" });
      else entries.delete(name);
    }
    for (const [name, change] of node.files) {
      const current = entries.get(name);
      if (current?.type === "tree") throw new TreeEditError(`${prefix}${name} is a directory`);
      if (change.content === null) {
        if (!current) throw new TreeEditError(`${prefix}${name} does not exist`);
        entries.delete(name);
        continue;
      }
      const blob: GitObject = { type: "blob", body: change.content };
      objects.push(blob);
      const mode = change.mode ?? (current?.mode === "100755" ? "100755" : "100644");
      entries.set(name, { name, mode, hash: await hashObject(blob), type: "blob" });
    }

    if (!entries.size) return null;
    const tree: GitObject = { type: "tree", body: serializeTree([...entries.values()]) };
    objects.push(tree);
    return hashObject(tree);
  };

  const tree = (await write(baseTree, root, "")) ?? EMPTY_TREE_SHA;
  if (tree === EMPTY_TREE_SHA) objects.push({ type: "tree", body: new Uint8Array() });
  return { tree, objects };
}

export async function buildCommit(options: {
  tree: string;
  parents: string[];
  author: Identity;
  committer?: Identity;
  message: string;
  objects?: GitObject[];
  time?: number;
}): Promise<{ sha: string; pack: Uint8Array }> {
  const commit: GitObject = {
    type: "commit",
    body: serializeCommit({
      tree: options.tree,
      parents: options.parents,
      author: options.author,
      committer: options.committer ?? options.author,
      time: options.time ?? Math.floor(Date.now() / 1000),
      message: options.message,
    }),
  };
  const sha = await hashObject(commit);
  return { sha, pack: await buildPack([...(options.objects ?? []), commit]) };
}

/** A pack with no objects, for ref updates that point at existing commits. */
export function emptyPack(): Promise<Uint8Array> {
  return buildPack([]);
}
