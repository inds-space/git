// Git object encoding and packfile writing. Pure Web APIs only, so it runs in
// Workers and in `node --test`.

export type GitObjectType = "commit" | "tree" | "blob" | "tag";

export interface GitObject {
  type: GitObjectType;
  body: Uint8Array;
}

export interface TreeEntryInput {
  name: string;
  mode: string;
  hash: string;
}

export interface Identity {
  name: string;
  email: string;
}

export const ZERO_SHA = "0000000000000000000000000000000000000000";
export const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const encoder = new TextEncoder();

export function concatBytes(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

export function fromHex(hex: string): Uint8Array {
  if (!/^[0-9a-f]{40}$/.test(hex)) throw new Error(`invalid object id: ${hex}`);
  const out = new Uint8Array(20);
  for (let i = 0; i < 20; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function sha1(bytes: Uint8Array): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-1", new Uint8Array(bytes))));
}

export async function hashObject(object: GitObject): Promise<string> {
  const header = encoder.encode(`${object.type} ${object.body.length}\0`);
  return sha1(concatBytes([header, object.body]));
}

function isTreeMode(mode: string): boolean {
  return mode === "40000" || mode === "040000";
}

/** Git sorts tree entries bytewise, comparing directories as if their names ended in "/". */
function treeSortKey(entry: TreeEntryInput): Uint8Array {
  return encoder.encode(isTreeMode(entry.mode) ? entry.name + "/" : entry.name);
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

export function serializeTree(entries: TreeEntryInput[]): Uint8Array<ArrayBuffer> {
  const sorted = entries
    .map((entry) => ({ entry, key: treeSortKey(entry) }))
    .sort((a, b) => compareBytes(a.key, b.key));
  const parts: Uint8Array[] = [];
  for (const { entry } of sorted) {
    if (!entry.name || entry.name.includes("/") || entry.name.includes("\0")) {
      throw new Error(`invalid tree entry name: ${entry.name}`);
    }
    const mode = isTreeMode(entry.mode) ? "40000" : entry.mode;
    parts.push(encoder.encode(`${mode} ${entry.name}\0`), fromHex(entry.hash));
  }
  return concatBytes(parts);
}

function cleanIdentityPart(value: string): string {
  return value.replace(/[<>\n\r\0]/g, "").trim();
}

function formatIdentity(identity: Identity, unixSeconds: number): string {
  const name = cleanIdentityPart(identity.name) || "unknown";
  const email = cleanIdentityPart(identity.email);
  return `${name} <${email}> ${unixSeconds} +0000`;
}

export function serializeCommit(commit: {
  tree: string;
  parents: string[];
  author: Identity;
  committer: Identity;
  /** Committer time; also the author time unless `authorTime` is given. */
  time: number;
  authorTime?: number;
  message: string;
}): Uint8Array<ArrayBuffer> {
  const lines = [`tree ${commit.tree}`];
  for (const parent of commit.parents) lines.push(`parent ${parent}`);
  lines.push(`author ${formatIdentity(commit.author, commit.authorTime ?? commit.time)}`);
  lines.push(`committer ${formatIdentity(commit.committer, commit.time)}`);
  const message = commit.message.replace(/\r\n/g, "\n").replace(/\n*$/, "\n");
  return encoder.encode(lines.join("\n") + "\n\n" + message);
}

async function zlibDeflate(data: Uint8Array): Promise<Uint8Array> {
  // CompressionStream("deflate") produces the zlib (RFC 1950) wrapping that packfiles use.
  const stream = new Blob([new Uint8Array(data)]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const PACK_TYPE: Record<GitObjectType, number> = { commit: 1, tree: 2, blob: 3, tag: 4 };

function packObjectHeader(type: GitObjectType, size: number): Uint8Array {
  const bytes: number[] = [];
  let byte = (PACK_TYPE[type] << 4) | (size & 0x0f);
  let rest = Math.floor(size / 16);
  while (rest > 0) {
    bytes.push(byte | 0x80);
    byte = rest & 0x7f;
    rest = Math.floor(rest / 128);
  }
  bytes.push(byte);
  return new Uint8Array(bytes);
}

/** Write a version 2 packfile containing whole (undeltified) objects. */
export async function buildPack(objects: GitObject[]): Promise<Uint8Array<ArrayBuffer>> {
  const header = new Uint8Array(12);
  header.set(encoder.encode("PACK"), 0);
  const view = new DataView(header.buffer);
  view.setUint32(4, 2);
  view.setUint32(8, objects.length);
  const parts: Uint8Array[] = [header];
  for (const object of objects) {
    parts.push(packObjectHeader(object.type, object.body.length), await zlibDeflate(object.body));
  }
  const body = concatBytes(parts);
  const checksum = new Uint8Array(await crypto.subtle.digest("SHA-1", body));
  return concatBytes([body, checksum]);
}

/** Parse a tree object body into entries (the inverse of serializeTree). */
export function parseTree(body: Uint8Array): Array<{ name: string; mode: string; hash: string; type: "tree" | "blob" | "exec" | "symlink" | "gitlink" }> {
  const decoder = new TextDecoder();
  const entries: Array<{ name: string; mode: string; hash: string; type: "tree" | "blob" | "exec" | "symlink" | "gitlink" }> = [];
  let offset = 0;
  while (offset < body.length) {
    const space = body.indexOf(0x20, offset);
    const nul = body.indexOf(0, space);
    const mode = decoder.decode(body.subarray(offset, space));
    const name = decoder.decode(body.subarray(space + 1, nul));
    const hash = toHex(body.subarray(nul + 1, nul + 21));
    const type = mode === "40000" ? "tree" : mode === "160000" ? "gitlink" : mode === "120000" ? "symlink" : mode === "100755" ? "exec" : "blob";
    entries.push({ name, mode, hash, type });
    offset = nul + 21;
  }
  return entries;
}
