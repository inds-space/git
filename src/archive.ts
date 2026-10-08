import type { ObjectReader } from "./history.ts";

// Streaming .zip and .tar.gz archives of a Git tree. Each file is read,
// compressed and emitted in turn, so memory holds one file at a time.

export type ArchiveFormat = "zip" | "tar.gz";

const encoder = new TextEncoder();

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

interface ArchiveEntry {
  path: string;
  mode: string;
  bytes: Uint8Array;
}

/** Walk a tree depth-first, yielding files and symlinks (submodules are skipped). */
async function* walk(reader: Pick<ObjectReader, "readTree" | "readBlob">, tree: string, prefix: string): AsyncGenerator<ArchiveEntry> {
  const entries = (await reader.readTree(tree)) ?? [];
  for (const entry of entries) {
    const path = prefix + entry.name;
    if (entry.type === "tree") {
      yield* walk(reader, entry.hash, path + "/");
    } else if (entry.type !== "gitlink") {
      const blob = await reader.readBlob(entry.hash);
      if (blob) yield { path, mode: entry.mode, bytes: new Uint8Array(await blob.arrayBuffer()) };
    }
  }
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getUTCFullYear());
  return {
    time: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
  };
}

function unixMode(mode: string): number {
  if (mode === "120000") return 0o120777;
  if (mode === "100755") return 0o100755;
  return 0o100644;
}

function zipStream(entries: AsyncGenerator<ArchiveEntry>, root: string, mtime: Date): ReadableStream<Uint8Array> {
  const central: Uint8Array[] = [];
  let offset = 0;
  let count = 0;
  const { time, date } = dosDateTime(mtime);

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await entries.next();
      if (!next.done) {
        const entry = next.value;
        const name = encoder.encode(root + entry.path);
        const crc = crc32(entry.bytes);
        // Store files that do not shrink.
        let data = entry.bytes;
        let method = 0;
        if (entry.bytes.length > 64) {
          const compressed = await deflateRaw(entry.bytes);
          if (compressed.length < entry.bytes.length) {
            data = compressed;
            method = 8;
          }
        }

        const local = new Uint8Array(30 + name.length);
        const lv = new DataView(local.buffer);
        lv.setUint32(0, 0x04034b50, true);
        lv.setUint16(4, 20, true);
        lv.setUint16(6, 0x0800, true); // UTF-8 names
        lv.setUint16(8, method, true);
        lv.setUint16(10, time, true);
        lv.setUint16(12, date, true);
        lv.setUint32(14, crc, true);
        lv.setUint32(18, data.length, true);
        lv.setUint32(22, entry.bytes.length, true);
        lv.setUint16(26, name.length, true);
        local.set(name, 30);

        const header = new Uint8Array(46 + name.length);
        const cv = new DataView(header.buffer);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, (3 << 8) | 20, true); // made by Unix, so modes survive
        cv.setUint16(6, 20, true);
        cv.setUint16(8, 0x0800, true);
        cv.setUint16(10, method, true);
        cv.setUint16(12, time, true);
        cv.setUint16(14, date, true);
        cv.setUint32(16, crc, true);
        cv.setUint32(20, data.length, true);
        cv.setUint32(24, entry.bytes.length, true);
        cv.setUint16(28, name.length, true);
        cv.setUint32(38, unixMode(entry.mode) << 16 >>> 0, true);
        cv.setUint32(42, offset, true);
        header.set(name, 46);
        central.push(header);

        controller.enqueue(local);
        controller.enqueue(data);
        offset += local.length + data.length;
        count += 1;
        return;
      }

      let size = 0;
      for (const header of central) {
        controller.enqueue(header);
        size += header.length;
      }
      const end = new Uint8Array(22);
      const ev = new DataView(end.buffer);
      ev.setUint32(0, 0x06054b50, true);
      ev.setUint16(8, count, true);
      ev.setUint16(10, count, true);
      ev.setUint32(12, size, true);
      ev.setUint32(16, offset, true);
      controller.enqueue(end);
      controller.close();
    },
  });
}

function tarHeader(name: string, size: number, mode: number, type: string, mtime: number, linkname = ""): Uint8Array {
  const header = new Uint8Array(512);
  const write = (value: string, at: number, length: number) => header.set(encoder.encode(value).subarray(0, length), at);
  const octal = (value: number, length: number) => value.toString(8).padStart(length - 1, "0");
  write(name, 0, 100);
  write(octal(mode & 0o7777, 8), 100, 8);
  write(octal(0, 8), 108, 8);
  write(octal(0, 8), 116, 8);
  write(octal(size, 12), 124, 12);
  write(octal(mtime, 12), 136, 12);
  write("        ", 148, 8);
  write(type, 156, 1);
  write(linkname, 157, 100);
  write("ustar\u000000", 257, 8);
  let sum = 0;
  for (const byte of header) sum += byte;
  write(octal(sum, 7) + "\u0000", 148, 8);
  return header;
}

function padding(size: number): Uint8Array {
  return new Uint8Array((512 - (size % 512)) % 512);
}

/** A PAX record carries paths longer than the 100 bytes ustar allows. */
function paxRecord(key: string, value: string): Uint8Array {
  // The record length counts its own digits.
  const bodyLength = encoder.encode(` ${key}=${value}\n`).length;
  let length = bodyLength + 1;
  while (String(length).length + bodyLength !== length) length = String(length).length + bodyLength;
  return encoder.encode(`${length} ${key}=${value}\n`);
}

function tarStream(entries: AsyncGenerator<ArchiveEntry>, root: string, mtime: Date): ReadableStream<Uint8Array> {
  const seconds = Math.floor(mtime.getTime() / 1000);
  const raw = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await entries.next();
      if (next.done) {
        controller.enqueue(new Uint8Array(1024));
        controller.close();
        return;
      }
      const entry = next.value;
      const name = root + entry.path;
      const symlink = entry.mode === "120000";
      const target = symlink ? new TextDecoder().decode(entry.bytes) : "";
      if (encoder.encode(name).length > 100 || encoder.encode(target).length > 100) {
        const pax = [paxRecord("path", name), ...(symlink ? [paxRecord("linkpath", target)] : [])];
        const paxBytes = new Uint8Array(pax.reduce((n, item) => n + item.length, 0));
        let at = 0;
        for (const item of pax) {
          paxBytes.set(item, at);
          at += item.length;
        }
        controller.enqueue(tarHeader("PaxHeader", paxBytes.length, 0o644, "x", seconds));
        controller.enqueue(paxBytes);
        controller.enqueue(padding(paxBytes.length));
      }
      if (symlink) {
        controller.enqueue(tarHeader(name, 0, 0o777, "2", seconds, target));
      } else {
        controller.enqueue(tarHeader(name, entry.bytes.length, unixMode(entry.mode), "0", seconds));
        controller.enqueue(entry.bytes);
        controller.enqueue(padding(entry.bytes.length));
      }
    },
  });
  return raw.pipeThrough(new CompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>);
}

/** Stream an archive of `tree`, with every path under `root/`. */
export function archiveStream(
  reader: Pick<ObjectReader, "readTree" | "readBlob">,
  tree: string,
  format: ArchiveFormat,
  root: string,
  mtime: Date
): ReadableStream<Uint8Array> {
  const prefix = root.replace(/\/+$/, "") + "/";
  const entries = walk(reader, tree, "");
  return format === "zip" ? zipStream(entries, prefix, mtime) : tarStream(entries, prefix, mtime);
}
