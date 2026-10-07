// Minimal Git Smart HTTP client used by the Worker itself: ref discovery and
// receive-pack pushes against the Artifacts remote. No imports beyond Web APIs,
// so it is unit-testable under node.

import { concatBytes, ZERO_SHA } from "./objects.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const AGENT = "git/inds-forge";

export const FLUSH_PKT = encoder.encode("0000");
const DELIM_PKT = encoder.encode("0001");

export function pktLine(line: string | Uint8Array): Uint8Array {
  const body = typeof line === "string" ? encoder.encode(line) : line;
  const length = (body.length + 4).toString(16).padStart(4, "0");
  return concatBytes([encoder.encode(length), body]);
}

/** Yields packet payloads, or `null` for flush/delimiter/response-end packets. */
export function* readPktLines(buffer: Uint8Array): Generator<Uint8Array | null> {
  let offset = 0;
  while (offset + 4 <= buffer.length) {
    const length = parseInt(decoder.decode(buffer.subarray(offset, offset + 4)), 16);
    if (!Number.isFinite(length)) throw new Error("malformed pkt-line");
    if (length < 4) {
      offset += 4;
      yield null;
      continue;
    }
    if (offset + length > buffer.length) throw new Error("truncated pkt-line");
    yield buffer.subarray(offset + 4, offset + length);
    offset += length;
  }
}

export interface RefAdvertisement {
  /** Full ref name HEAD points at, e.g. refs/heads/main. */
  head: string | null;
  /** refs/heads/* and refs/tags/* to object id. */
  refs: Map<string, string>;
  /** Annotated tag ref to the commit it peels to. */
  peeled: Map<string, string>;
}

export interface GitRemote {
  url: string;
  token: string;
}

function remoteHeaders(remote: GitRemote, extra: Record<string, string> = {}): Headers {
  return new Headers({ authorization: `Bearer ${remote.token}`, "user-agent": AGENT, ...extra });
}

/** Branches, tags, and the pull request heads the forge maintains. */
const TRACKED_REF = /^refs\/(heads|tags|pull)\//;

export function parseV0Advertisement(buffer: Uint8Array): RefAdvertisement | "v2" {
  const result: RefAdvertisement = { head: null, refs: new Map(), peeled: new Map() };
  let first = true;
  for (const pkt of readPktLines(buffer)) {
    if (!pkt) continue;
    let line = decoder.decode(pkt).replace(/\n$/, "");
    if (line.startsWith("# service=")) continue;
    if (line === "version 2") return "v2";
    if (first) {
      first = false;
      const nul = line.indexOf("\0");
      if (nul >= 0) {
        const caps = line.slice(nul + 1).split(" ");
        line = line.slice(0, nul);
        for (const cap of caps) {
          if (cap.startsWith("symref=HEAD:")) result.head = cap.slice("symref=HEAD:".length);
        }
      }
    }
    const space = line.indexOf(" ");
    if (space !== 40) continue;
    const oid = line.slice(0, 40);
    const name = line.slice(41);
    if (name === "capabilities^{}") continue;
    if (name.endsWith("^{}")) {
      result.peeled.set(name.slice(0, -3), oid);
    } else if (TRACKED_REF.test(name)) {
      result.refs.set(name, oid);
    } else if (name === "HEAD" && !result.head) {
      // Without a symref capability, infer HEAD later from matching branch tips.
      result.peeled.set("HEAD", oid);
    }
  }
  if (!result.head && result.peeled.has("HEAD")) {
    const headOid = result.peeled.get("HEAD");
    for (const [name, oid] of result.refs) {
      if (oid === headOid && name.startsWith("refs/heads/")) {
        result.head = name;
        break;
      }
    }
  }
  result.peeled.delete("HEAD");
  return result;
}

export function parseV2LsRefs(buffer: Uint8Array): RefAdvertisement {
  const result: RefAdvertisement = { head: null, refs: new Map(), peeled: new Map() };
  for (const pkt of readPktLines(buffer)) {
    if (!pkt) continue;
    const [oid, name, ...attributes] = decoder.decode(pkt).replace(/\n$/, "").split(" ");
    if (!oid || !name) continue;
    for (const attribute of attributes) {
      if (attribute.startsWith("symref-target:") && name === "HEAD") result.head = attribute.slice(14);
      if (attribute.startsWith("peeled:")) result.peeled.set(name, attribute.slice(7));
    }
    if (TRACKED_REF.test(name)) result.refs.set(name, oid);
  }
  return result;
}

export async function listRefs(remote: GitRemote): Promise<RefAdvertisement> {
  const response = await fetch(`${remote.url}/info/refs?service=git-upload-pack`, {
    headers: remoteHeaders(remote),
  });
  if (!response.ok) throw new Error(`ref discovery failed: HTTP ${response.status}`);
  const parsed = parseV0Advertisement(new Uint8Array(await response.arrayBuffer()));
  if (parsed !== "v2") return parsed;

  const body = concatBytes([
    pktLine("command=ls-refs\n"),
    pktLine(`agent=${AGENT}\n`),
    DELIM_PKT,
    pktLine("peel\n"),
    pktLine("symrefs\n"),
    pktLine("ref-prefix HEAD\n"),
    pktLine("ref-prefix refs/heads/\n"),
    pktLine("ref-prefix refs/tags/\n"),
    pktLine("ref-prefix refs/pull/\n"),
    FLUSH_PKT,
  ]);
  const lsRefs = await fetch(`${remote.url}/git-upload-pack`, {
    method: "POST",
    headers: remoteHeaders(remote, {
      "content-type": "application/x-git-upload-pack-request",
      accept: "application/x-git-upload-pack-result",
      "git-protocol": "version=2",
    }),
    body,
  });
  if (!lsRefs.ok) throw new Error(`ls-refs failed: HTTP ${lsRefs.status}`);
  return parseV2LsRefs(new Uint8Array(await lsRefs.arrayBuffer()));
}

export interface RefUpdate {
  ref: string;
  old: string;
  new: string;
}

export interface PushResult {
  ok: boolean;
  unpackError: string | null;
  refs: Map<string, string | null>;
}

export function encodeReceivePackRequest(updates: RefUpdate[], pack: Uint8Array | null): Uint8Array<ArrayBuffer> {
  if (!updates.length) throw new Error("no ref updates");
  const parts: Uint8Array[] = updates.map((update, index) =>
    pktLine(`${update.old} ${update.new} ${update.ref}${index === 0 ? `\0report-status agent=${AGENT}` : ""}\n`)
  );
  parts.push(FLUSH_PKT);
  const deletesOnly = updates.every((update) => update.new === ZERO_SHA);
  if (!deletesOnly) {
    if (!pack) throw new Error("a pack is required unless every update deletes a ref");
    parts.push(pack);
  }
  return concatBytes(parts);
}

export function parseReportStatus(buffer: Uint8Array, updates: RefUpdate[]): PushResult {
  const result: PushResult = { ok: false, unpackError: "missing report-status", refs: new Map() };
  for (const pkt of readPktLines(buffer)) {
    if (!pkt) continue;
    const line = decoder.decode(pkt).replace(/\n$/, "");
    if (line.startsWith("unpack ")) {
      const status = line.slice(7);
      result.unpackError = status === "ok" ? null : status;
    } else if (line.startsWith("ok ")) {
      result.refs.set(line.slice(3), null);
    } else if (line.startsWith("ng ")) {
      const rest = line.slice(3);
      const space = rest.indexOf(" ");
      result.refs.set(space < 0 ? rest : rest.slice(0, space), space < 0 ? "rejected" : rest.slice(space + 1));
    }
  }
  result.ok = result.unpackError === null && updates.every((update) => result.refs.get(update.ref) === null);
  return result;
}

/**
 * Update refs on the remote. Each update carries the expected old value, so a
 * ref that moved since it was read is rejected rather than overwritten.
 */
export async function pushRefs(remote: GitRemote, updates: RefUpdate[], pack: Uint8Array | null): Promise<PushResult> {
  const response = await fetch(`${remote.url}/git-receive-pack`, {
    method: "POST",
    headers: remoteHeaders(remote, {
      "content-type": "application/x-git-receive-pack-request",
      accept: "application/x-git-receive-pack-result",
    }),
    body: encodeReceivePackRequest(updates, pack),
  });
  if (!response.ok) {
    return { ok: false, unpackError: `HTTP ${response.status}`, refs: new Map() };
  }
  return parseReportStatus(new Uint8Array(await response.arrayBuffer()), updates);
}

/**
 * Split a side-band-64k stream (band 1 data, 2 progress, 3 fatal error) and
 * return the band-1 bytes after the first pkt-line section.
 */
export function demuxSideBand(buffer: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const pkt of readPktLines(buffer)) {
    if (!pkt || !pkt.length) continue;
    const band = pkt[0];
    if (band === 1) parts.push(pkt.subarray(1));
    else if (band === 3) throw new Error(`remote error: ${decoder.decode(pkt.subarray(1)).trim()}`);
  }
  return concatBytes(parts);
}

/**
 * Fetch a packfile containing `wants` from a remote, assuming the receiver
 * already has `haves`. Speaks protocol v0, or v2 when the server requires it.
 */
export async function fetchPack(remote: GitRemote, wants: string[], haves: string[]): Promise<Uint8Array> {
  if (!wants.length) throw new Error("nothing to fetch");
  const discovery = await fetch(`${remote.url}/info/refs?service=git-upload-pack`, { headers: remoteHeaders(remote) });
  if (!discovery.ok) throw new Error(`ref discovery failed: HTTP ${discovery.status}`);
  const v2 = parseV0Advertisement(new Uint8Array(await discovery.arrayBuffer())) === "v2";

  const lines: Uint8Array[] = [];
  if (v2) {
    lines.push(pktLine("command=fetch\n"), pktLine(`agent=${AGENT}\n`), DELIM_PKT, pktLine("ofs-delta\n"), pktLine("no-progress\n"));
    for (const want of wants) lines.push(pktLine(`want ${want}\n`));
    for (const have of haves.slice(0, 256)) lines.push(pktLine(`have ${have}\n`));
    lines.push(pktLine("done\n"), FLUSH_PKT);
  } else {
    wants.forEach((want, index) => lines.push(pktLine(`want ${want}${index === 0 ? ` side-band-64k ofs-delta no-progress agent=${AGENT}` : ""}\n`)));
    lines.push(FLUSH_PKT);
    for (const have of haves.slice(0, 256)) lines.push(pktLine(`have ${have}\n`));
    lines.push(pktLine("done\n"));
  }

  const response = await fetch(`${remote.url}/git-upload-pack`, {
    method: "POST",
    headers: remoteHeaders(remote, {
      "content-type": "application/x-git-upload-pack-request",
      accept: "application/x-git-upload-pack-result",
      ...(v2 ? { "git-protocol": "version=2" } : {}),
    }),
    body: concatBytes(lines),
  });
  if (!response.ok) throw new Error(`fetch failed: HTTP ${response.status}`);
  const body = new Uint8Array(await response.arrayBuffer());

  // Skip the acknowledgement section (NAK/ACK lines, or v2's "packfile" header) up to the side-band data.
  let offset = 0;
  while (offset + 4 <= body.length) {
    const length = parseInt(decoder.decode(body.subarray(offset, offset + 4)), 16);
    if (length < 4) {
      offset += 4;
      continue;
    }
    const payload = body.subarray(offset + 4, offset + length);
    const textLine = decoder.decode(payload.subarray(0, 8));
    if (payload[0] === 1 || payload[0] === 2 || payload[0] === 3) {
      if (!textLine.startsWith("ACK") && !textLine.startsWith("NAK")) break;
    }
    offset += length;
  }
  const pack = demuxSideBand(body.subarray(offset));
  if (decoder.decode(pack.subarray(0, 4)) !== "PACK") throw new Error("remote did not send a packfile");
  return pack;
}

/**
 * Point HEAD at another branch in a v0 ref advertisement (the symref
 * capability and HEAD's object id), so clones check out that branch.
 */
export function rewriteHeadV0(buffer: Uint8Array, headRef: string): Uint8Array {
  const out: Uint8Array[] = [];
  let headSha: string | null = null;
  for (const pkt of readPktLines(buffer)) {
    if (!pkt) continue;
    const line = decoder.decode(pkt).replace(/\n$/, "");
    const space = line.indexOf(" ");
    const nul = line.indexOf("\0");
    const name = nul >= 0 ? line.slice(space + 1, nul) : line.slice(space + 1);
    if (name === headRef) headSha = line.slice(0, 40);
  }
  if (!headSha) return buffer;

  for (const pkt of readPktLines(buffer)) {
    if (!pkt) {
      out.push(FLUSH_PKT);
      continue;
    }
    const line = decoder.decode(pkt).replace(/\n$/, "");
    const nul = line.indexOf("\0");
    const refPart = nul >= 0 ? line.slice(0, nul) : line;
    if (refPart.endsWith(" HEAD") && refPart.length === 45) {
      let caps = nul >= 0 ? line.slice(nul + 1) : "";
      caps = caps.split(" ").filter((cap) => !cap.startsWith("symref=HEAD:")).concat(`symref=HEAD:${headRef}`).join(" ");
      out.push(pktLine(`${headSha} HEAD${nul >= 0 ? "\0" + caps : ""}\n`));
    } else {
      out.push(pkt.length ? pktLine(pkt) : FLUSH_PKT);
    }
  }
  return concatBytes(out);
}

/** Same as rewriteHeadV0 for a protocol v2 ls-refs response. */
export function rewriteHeadV2(buffer: Uint8Array, headRef: string): Uint8Array {
  let headSha: string | null = null;
  const lines: Array<string | null> = [];
  for (const pkt of readPktLines(buffer)) {
    if (!pkt) {
      lines.push(null);
      continue;
    }
    const line = decoder.decode(pkt).replace(/\n$/, "");
    lines.push(line);
    const [oid, name] = line.split(" ");
    if (name === headRef) headSha = oid;
  }
  if (!headSha) return buffer;
  return concatBytes(lines.map((line) => {
    if (line === null) return FLUSH_PKT;
    const [oid, name, ...attributes] = line.split(" ");
    if (name !== "HEAD" || oid.length !== 40) return pktLine(line + "\n");
    const rest = attributes.filter((attribute) => !attribute.startsWith("symref-target:"));
    return pktLine([headSha, "HEAD", `symref-target:${headRef}`, ...rest].join(" ") + "\n");
  }));
}

/**
 * Read the ref-update commands at the start of a receive-pack request.
 * Returns them with the bytes consumed so far, so the request can be
 * forwarded unchanged.
 */
export async function readPushCommands(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<{ updates: RefUpdate[]; consumed: Uint8Array }> {
  const chunks: Uint8Array[] = [];
  let buffered = new Uint8Array(0);
  const updates: RefUpdate[] = [];
  let offset = 0;
  for (;;) {
    while (offset + 4 <= buffered.length) {
      const length = parseInt(decoder.decode(buffered.subarray(offset, offset + 4)), 16);
      if (!Number.isFinite(length)) throw new Error("malformed push request");
      if (length === 0) return { updates, consumed: buffered };
      if (length < 4 || offset + length > buffered.length) break;
      const line = decoder.decode(buffered.subarray(offset + 4, offset + length)).replace(/\n$/, "").split("\0")[0];
      const [old, next, ref] = line.split(" ");
      if (old?.length === 40 && next?.length === 40 && ref) updates.push({ old, new: next, ref });
      offset += length;
    }
    if (buffered.length > 1024 * 1024) throw new Error("push command list too large");
    const { value, done } = await reader.read();
    if (done) return { updates, consumed: buffered };
    chunks.push(value);
    buffered = concatBytes(chunks);
  }
}
