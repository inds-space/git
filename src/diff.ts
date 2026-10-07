// Line diffing (Myers), unified hunks, and a diff3 merge. Pure functions.

export interface DiffLine {
  /** " " context, "+" added, "-" removed */
  t: " " | "+" | "-";
  /** Line text without its trailing newline. */
  s: string;
}

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

/** Split text into lines, keeping each line's terminator so joins are lossless. */
export function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/(?<=\n)/);
  return lines;
}

export function isBinary(bytes: Uint8Array): boolean {
  const length = Math.min(bytes.length, 8000);
  for (let i = 0; i < length; i += 1) if (bytes[i] === 0) return true;
  return false;
}

/**
 * Longest-common-subsequence matches between `a` and `b` as [aIndex, bIndex]
 * pairs in increasing order, or `null` when the edit distance exceeds `maxEdits`.
 */
export function matchLines(a: string[], b: string[], maxEdits = 4000): Array<[number, number]> | null {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > prefix && endB > prefix && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const core = myers(a.slice(prefix, endA), b.slice(prefix, endB), maxEdits);
  if (!core) return null;

  const matches: Array<[number, number]> = [];
  for (let i = 0; i < prefix; i += 1) matches.push([i, i]);
  for (const [x, y] of core) matches.push([x + prefix, y + prefix]);
  for (let i = 0; endA + i < a.length; i += 1) matches.push([endA + i, endB + i]);
  return matches;
}

function myers(a: string[], b: string[], maxEdits: number): Array<[number, number]> | null {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) return [];

  const limit = Math.min(n + m, maxEdits);
  const offset = limit + 1;
  const v = new Int32Array(2 * limit + 3);
  v[offset + 1] = 0;
  const trace: Int32Array[] = [];

  for (let d = 0; d <= limit; d += 1) {
    // Snapshot of the previous round for k in [-d-1, d+1], needed to backtrack.
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) x = v[offset + k + 1];
      else x = v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrack(trace, d, n, m);
    }
  }
  return null;
}

function backtrack(trace: Int32Array[], depth: number, n: number, m: number): Array<[number, number]> {
  const matches: Array<[number, number]> = [];
  let x = n;
  let y = m;
  for (let d = depth; d > 0; d -= 1) {
    const snapshot = trace[d];
    const at = (k: number) => snapshot[k + d + 1];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      matches.push([x, y]);
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    matches.push([x, y]);
  }
  return matches.reverse();
}

function stripEol(line: string): string {
  return line.endsWith("\r\n") ? line.slice(0, -2) : line.endsWith("\n") ? line.slice(0, -1) : line;
}

/** Unified diff hunks. Returns null if the files are too different to diff cheaply. */
export function diffLines(oldText: string, newText: string, context = 3): Hunk[] | null {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const matches = matchLines(a, b);
  if (!matches) return null;

  type Op = { t: DiffLine["t"]; a: number; b: number };
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  for (const [mi, mj] of [...matches, [a.length, b.length] as [number, number]]) {
    while (i < mi) ops.push({ t: "-", a: i++, b: j });
    while (j < mj) ops.push({ t: "+", a: i, b: j++ });
    if (mi < a.length) ops.push({ t: " ", a: i++, b: j++ });
  }

  const hunks: Hunk[] = [];
  let index = 0;
  while (index < ops.length) {
    while (index < ops.length && ops[index].t === " ") index += 1;
    if (index >= ops.length) break;
    const start = Math.max(0, index - context);
    let end = index;
    // Extend while the next change is within 2*context lines.
    while (end < ops.length) {
      if (ops[end].t !== " ") {
        end += 1;
        continue;
      }
      let run = end;
      while (run < ops.length && ops[run].t === " ") run += 1;
      if (run >= ops.length || run - end > context * 2) {
        end = Math.min(ops.length, end + context);
        break;
      }
      end = run;
    }
    const slice = ops.slice(start, end);
    const first = slice[0];
    const hunk: Hunk = {
      oldStart: first.a + 1,
      newStart: first.b + 1,
      oldLines: slice.filter((op) => op.t !== "+").length,
      newLines: slice.filter((op) => op.t !== "-").length,
      lines: slice.map((op) => ({ t: op.t, s: stripEol(op.t === "+" ? b[op.b] : a[op.a]) })),
    };
    if (hunk.oldLines === 0) hunk.oldStart -= 1;
    if (hunk.newLines === 0) hunk.newStart -= 1;
    hunks.push(hunk);
    index = end;
  }
  return hunks;
}

export type Merge3Result = { ok: true; text: string } | { ok: false };

/**
 * Three-way line merge (diff3). Succeeds only when every changed region was
 * changed on at most one side, or identically on both.
 */
export function merge3(baseText: string, oursText: string, theirsText: string): Merge3Result {
  const base = splitLines(baseText);
  const ours = splitLines(oursText);
  const theirs = splitLines(theirsText);
  const matchOurs = matchLines(base, ours);
  const matchTheirs = matchLines(base, theirs);
  if (!matchOurs || !matchTheirs) return { ok: false };

  const toOurs = new Int32Array(base.length).fill(-1);
  const toTheirs = new Int32Array(base.length).fill(-1);
  for (const [b, o] of matchOurs) toOurs[b] = o;
  for (const [b, t] of matchTheirs) toTheirs[b] = t;

  const out: string[] = [];
  const same = (x: string[], y: string[]) => x.length === y.length && x.every((line, i) => line === y[i]);
  let i = 0;
  let j = 0;
  let k = 0;
  while (i < base.length || j < ours.length || k < theirs.length) {
    if (i < base.length && toOurs[i] === j && toTheirs[i] === k) {
      out.push(base[i]);
      i += 1;
      j += 1;
      k += 1;
      continue;
    }
    // Find the next base line that both sides kept: the end of this unstable chunk.
    let next = i;
    while (next < base.length && (toOurs[next] < j || toTheirs[next] < k)) next += 1;
    const nextOurs = next < base.length ? toOurs[next] : ours.length;
    const nextTheirs = next < base.length ? toTheirs[next] : theirs.length;
    const chunkBase = base.slice(i, next);
    const chunkOurs = ours.slice(j, nextOurs);
    const chunkTheirs = theirs.slice(k, nextTheirs);
    if (same(chunkOurs, chunkBase)) out.push(...chunkTheirs);
    else if (same(chunkTheirs, chunkBase)) out.push(...chunkOurs);
    else if (same(chunkOurs, chunkTheirs)) out.push(...chunkOurs);
    else return { ok: false };
    i = next;
    j = nextOurs;
    k = nextTheirs;
  }
  return { ok: true, text: out.join("") };
}
