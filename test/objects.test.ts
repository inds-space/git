import assert from "node:assert/strict";
import { after, test } from "node:test";
import { buildPack, EMPTY_TREE_SHA, hashObject, serializeCommit, serializeTree } from "../src/objects.ts";
import { Fixture, git, gitInput } from "./helpers.ts";

const fixture = new Fixture();
after(() => fixture.cleanup());

test("tree serialization and hashing match git, including git's directory sort order", async () => {
  fixture.commit({ "a.txt": "a\n", "a-b/x.txt": "x\n", "a.b": "dot\n", "a/z.txt": "z\n", "run.sh": "#!/bin/sh\n" }, "tree");
  git(fixture.work, "update-index", "--chmod=+x", "run.sh");
  git(fixture.work, "commit", "-q", "-m", "exec");
  const expected = git(fixture.work, "rev-parse", "HEAD^{tree}");

  const entries = git(fixture.work, "ls-tree", "HEAD").split("\n").map((line) => {
    const [meta, name] = line.split("\t");
    const [mode, , hash] = meta.split(" ");
    return { name, mode: mode.replace(/^0+/, ""), hash };
  });
  // Shuffle: serializeTree must sort on its own.
  entries.reverse();
  const tree = { type: "tree" as const, body: serializeTree(entries) };
  assert.equal(await hashObject(tree), expected);
});

test("empty tree hash", async () => {
  assert.equal(await hashObject({ type: "tree", body: new Uint8Array() }), EMPTY_TREE_SHA);
});

test("commits hash like git and packs are accepted by index-pack", async () => {
  const tree = git(fixture.work, "rev-parse", "HEAD^{tree}");
  const parent = git(fixture.work, "rev-parse", "HEAD");
  const body = serializeCommit({
    tree,
    parents: [parent],
    author: { name: "Ada <Lovelace>", email: "ada@example.com" },
    committer: { name: "git.inds.space", email: "noreply@inds.space" },
    time: 1_700_000_000,
    message: "Merge pull request #1\n\nBody",
  });
  const sha = await hashObject({ type: "commit", body });
  const expected = gitInput(fixture.work, body, "hash-object", "-t", "commit", "--stdin");
  assert.equal(sha, expected);

  const blob = { type: "blob" as const, body: new TextEncoder().encode("x".repeat(70_000)) };
  const pack = await buildPack([blob, { type: "commit", body }]);
  const output = gitInput(fixture.bare, pack, "index-pack", "--stdin", "--fix-thin");
  assert.match(output, /^pack\s+[0-9a-f]{40}$/);
  assert.equal(git(fixture.bare, "cat-file", "-t", sha), "commit");
  assert.equal(git(fixture.bare, "cat-file", "-s", await hashObject(blob)), "70000");
});
