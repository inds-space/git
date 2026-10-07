import assert from "node:assert/strict";
import { test } from "node:test";
import { diffLines, matchLines, merge3, splitLines } from "../src/diff.ts";

function render(oldText: string, newText: string): string {
  return (diffLines(oldText, newText) ?? [])
    .map((hunk) =>
      `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n` +
      hunk.lines.map((line) => line.t + line.s).join("\n")
    )
    .join("\n");
}

test("splitLines keeps terminators", () => {
  assert.deepEqual(splitLines("a\nb\r\nc"), ["a\n", "b\r\n", "c"]);
  assert.deepEqual(splitLines(""), []);
});

test("matchLines finds a longest common subsequence", () => {
  const a = "abcabba".split("");
  const b = "cbabac".split("");
  const matches = matchLines(a, b)!;
  assert.equal(matches.length, 4);
  for (const [i, j] of matches) assert.equal(a[i], b[j]);
  for (let k = 1; k < matches.length; k += 1) {
    assert.ok(matches[k][0] > matches[k - 1][0] && matches[k][1] > matches[k - 1][1]);
  }
});

test("unified hunks with context and separate hunks for distant changes", () => {
  const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const after = before.replace("line 2\n", "line two\n").replace("line 18\n", "");
  assert.equal(render(before, after), [
    "@@ -1,5 +1,5 @@",
    " line 1",
    "-line 2",
    "+line two",
    " line 3",
    " line 4",
    " line 5",
    "@@ -15,6 +15,5 @@",
    " line 15",
    " line 16",
    " line 17",
    "-line 18",
    " line 19",
    " line 20",
  ].join("\n"));
});

test("added and deleted files", () => {
  assert.equal(render("", "a\nb\n"), "@@ -0,0 +1,2 @@\n+a\n+b");
  assert.equal(render("a\n", ""), "@@ -1,1 +0,0 @@\n-a");
  assert.deepEqual(diffLines("same\n", "same\n"), []);
});

test("very different large inputs give up instead of burning CPU", () => {
  const a = Array.from({ length: 6000 }, (_, i) => `a${i}`);
  const b = Array.from({ length: 6000 }, (_, i) => `b${i}`);
  assert.equal(matchLines(a, b, 1000), null);
});

test("merge3 combines non-overlapping edits", () => {
  const base = "one\ntwo\nthree\nfour\nfive\n";
  const ours = "ONE\ntwo\nthree\nfour\nfive\n";
  const theirs = "one\ntwo\nthree\nfour\nFIVE\nsix\n";
  assert.deepEqual(merge3(base, ours, theirs), { ok: true, text: "ONE\ntwo\nthree\nfour\nFIVE\nsix\n" });
});

test("merge3 accepts identical edits on both sides", () => {
  assert.deepEqual(merge3("a\nb\n", "a\nB\n", "a\nB\n"), { ok: true, text: "a\nB\n" });
});

test("merge3 reports overlapping edits as a conflict", () => {
  assert.deepEqual(merge3("a\nb\nc\n", "a\nX\nc\n", "a\nY\nc\n"), { ok: false });
});

test("merge3 handles insertions at the same spot as a conflict and at different spots cleanly", () => {
  assert.deepEqual(merge3("a\nb\n", "a\nx\nb\n", "a\ny\nb\n"), { ok: false });
  assert.deepEqual(merge3("a\nb\nc\n", "x\na\nb\nc\n", "a\nb\nc\ny\n"), { ok: true, text: "x\na\nb\nc\ny\n" });
});

test("merge3 with an empty base (both sides added the file)", () => {
  assert.deepEqual(merge3("", "same\n", "same\n"), { ok: true, text: "same\n" });
  assert.deepEqual(merge3("", "a\n", "b\n"), { ok: false });
});
