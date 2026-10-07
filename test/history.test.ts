import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { archiveStream } from "../src/archive.ts";
import { blame, fileHistory } from "../src/blame.ts";
import { applyChanges, buildCommit } from "../src/commits.ts";
import { pushRefs } from "../src/gitproto.ts";
import { diffTrees, mergeBase } from "../src/history.ts";
import { rebaseCommits } from "../src/merge.ts";
import { Fixture, git, gitReader, startGitServer } from "./helpers.ts";

let fixture: Fixture;
beforeEach(() => {
  fixture?.cleanup();
  fixture = new Fixture();
});
after(() => fixture?.cleanup());

const lines = (count: number, tag = "line") => Array.from({ length: count }, (_, i) => `${tag} ${i + 1}`).join("\n") + "\n";
const encode = (text: string) => new TextEncoder().encode(text);

describe("renames", () => {
  test("exact and similar renames are detected; unrelated add/delete pairs are not", async () => {
    fixture.commit({ "src/old.ts": lines(40), "docs/notes.md": lines(30, "note"), "gone.txt": "bye\n" }, "initial");
    const before = git(fixture.work, "rev-parse", "HEAD^{tree}");
    fixture.commit({
      "src/old.ts": null,
      "lib/new.ts": lines(40).replace("line 7\n", "line seven\n"),
      "docs/notes.md": null,
      "docs/guide/notes.md": lines(30, "note"),
      "gone.txt": null,
      "fresh.txt": "hello\n",
    }, "move things");
    const afterTree = git(fixture.work, "rev-parse", "HEAD^{tree}");
    const reader = gitReader(fixture.work + "/.git");
    const { files } = await diffTrees(reader, before, afterTree);
    const summary = files.map((file) => [file.status, file.oldPath ?? null, file.path, file.similarity ?? null]);
    assert.deepEqual(summary.sort(), [
      ["added", null, "fresh.txt", null],
      ["deleted", null, "gone.txt", null],
      ["renamed", "docs/notes.md", "docs/guide/notes.md", 100],
      ["renamed", "src/old.ts", "lib/new.ts", 97],
    ].sort());
  });
});

describe("file history and blame", () => {
  test("history follows renames and matches git log --follow", async () => {
    fixture.commit({ "a.txt": "one\n" }, "add a");
    fixture.commit({ "other.txt": "x\n" }, "unrelated");
    fixture.commit({ "a.txt": "one\ntwo\n" }, "edit a");
    fixture.commit({ "a.txt": null, "b.txt": "one\ntwo\n" }, "rename a to b");
    fixture.commit({ "b.txt": "one\ntwo\nthree\n" }, "edit b");
    const head = git(fixture.work, "rev-parse", "HEAD");
    const expected = git(fixture.work, "log", "--first-parent", "--follow", "--format=%H", "--", "b.txt").split("\n");

    const history = await fileHistory(gitReader(fixture.work + "/.git"), head, "b.txt");
    assert.deepEqual(history.commits.map((entry) => entry.commit.hash), expected);
    assert.deepEqual(history.commits.map((entry) => entry.path), ["b.txt", "b.txt", "a.txt", "a.txt"]);
    assert.equal(history.next, null);

    const paged = await fileHistory(gitReader(fixture.work + "/.git"), head, "b.txt", { limit: 2 });
    assert.equal(paged.commits.length, 2);
    assert.ok(paged.next);
    const rest = await fileHistory(gitReader(fixture.work + "/.git"), paged.next!.sha, paged.next!.path);
    assert.deepEqual([...paged.commits, ...rest.commits].map((entry) => entry.commit.hash), expected);
  });

  test("blame matches git blame --first-parent, across a rename", async () => {
    fixture.commit({ "f.txt": "alpha\nbeta\ngamma\n" }, "first");
    fixture.commit({ "f.txt": "alpha\nBETA\ngamma\ndelta\n" }, "second");
    fixture.commit({ "f.txt": null, "g.txt": "alpha\nBETA\ngamma\ndelta\n" }, "rename");
    fixture.commit({ "g.txt": "zero\nalpha\nBETA\ngamma\ndelta\n" }, "third");
    const head = git(fixture.work, "rev-parse", "HEAD");
    const porcelain = git(fixture.work, "blame", "--first-parent", "-M", "-C", "--line-porcelain", "g.txt");
    const expected = porcelain.split("\n").filter((line) => /^[0-9a-f]{40} /.test(line)).map((line) => line.slice(0, 40));

    const result = await blame(gitReader(fixture.work + "/.git"), head, "g.txt");
    assert.ok(result);
    assert.equal(result.complete, true);
    const perLine: string[] = [];
    for (const range of result.ranges) for (let i = 0; i < range.count; i += 1) perLine.push(range.commit);
    assert.deepEqual(perLine, expected);
    assert.equal(result.lines, 5);
  });
});

describe("writing commits", () => {
  test("applyChanges produces the same tree as git for edits, adds, deletes and nested paths", async () => {
    fixture.commit({ "keep.txt": "keep\n", "dir/a.txt": "a\n", "dir/sub/b.txt": "b\n", "rm/only.txt": "x\n" }, "base");
    const base = git(fixture.work, "rev-parse", "HEAD^{tree}");
    const reader = gitReader(fixture.work + "/.git");
    const { tree } = await applyChanges(reader, base, [
      { path: "dir/a.txt", content: encode("changed\n") },
      { path: "dir/sub/new.txt", content: encode("new\n") },
      { path: "rm/only.txt", content: null },
      { path: "top/level/file.sh", content: encode("#!/bin/sh\n"), mode: "100755" },
    ]);
    fixture.commit({ "dir/a.txt": "changed\n", "dir/sub/new.txt": "new\n", "rm/only.txt": null, "top/level/file.sh": "#!/bin/sh\n" }, "same edits");
    git(fixture.work, "update-index", "--chmod=+x", "top/level/file.sh");
    git(fixture.work, "commit", "-q", "--amend", "--no-edit");
    assert.equal(tree, git(fixture.work, "rev-parse", "HEAD^{tree}"));

    await assert.rejects(applyChanges(reader, base, [{ path: "keep.txt/inner", content: encode("x") }]), /is a file/);
    await assert.rejects(applyChanges(reader, base, [{ path: "missing.txt", content: null }]), /does not exist/);
    await assert.rejects(applyChanges(reader, base, [{ path: "../escape", content: encode("x") }]), /invalid path/);
  });

  test("a first commit into an empty repository is pushed over smart http", async () => {
    const server = await startGitServer(fixture.root, "t");
    try {
      const { tree, objects } = await applyChanges({ readTree: async () => [] }, null, [{ path: "README.md", content: encode("# hi\n") }]);
      const commit = await buildCommit({ tree, parents: [], author: { name: "Ada", email: "ada@example.com" }, message: "Initial commit", objects });
      const result = await pushRefs({ url: `${server.url}/repo.git`, token: "t" }, [{ ref: "refs/heads/main", old: "0".repeat(40), new: commit.sha }], commit.pack);
      assert.equal(result.ok, true);
      assert.equal(git(fixture.bare, "show", "main:README.md"), "# hi");
    } finally {
      server.server.close();
    }
  });
});

describe("rebase merge", () => {
  test("replays commits onto the base with original authorship and the same result as git rebase", async () => {
    fixture.commit({ "a.txt": lines(20) }, "initial");
    fixture.checkout("feature", true);
    fixture.commit({ "a.txt": lines(20).replace("line 18\n", "line 18 feature\n") }, "feature one");
    fixture.commit({ "b.txt": "feature file\n" }, "feature two");
    fixture.checkout("main");
    fixture.commit({ "a.txt": lines(20).replace("line 2\n", "line 2 main\n") }, "main change");
    fixture.push("main", "feature");

    const reader = gitReader(fixture.bare);
    const main = git(fixture.bare, "rev-parse", "main");
    const feature = git(fixture.bare, "rev-parse", "feature");
    const result = await rebaseCommits({
      reader, baseSha: main, headSha: feature, mergeBase: await mergeBase(reader, main, feature),
      committer: { name: "git.inds.space", email: "noreply@inds.space" },
    });
    assert.equal(result.status, "clean");
    if (result.status !== "clean") return;
    assert.equal(result.commits, 2);

    const server = await startGitServer(fixture.root, "t");
    try {
      const pushed = await pushRefs({ url: `${server.url}/repo.git`, token: "t" }, [{ ref: "refs/heads/main", old: main, new: result.sha }], result.pack);
      assert.equal(pushed.ok, true);
    } finally {
      server.server.close();
    }
    git(fixture.bare, "fsck", "--strict", "--no-dangling");
    assert.equal(git(fixture.bare, "log", "--format=%s|%an|%cn", "main", "-3"), "feature two|Test|git.inds.space\nfeature one|Test|git.inds.space\nmain change|Test|Test");
    assert.equal(git(fixture.bare, "log", "-1", "--format=%at", "main"), git(fixture.bare, "log", "-1", "--format=%at", "feature"));

    git(fixture.work, "checkout", "-q", "feature");
    git(fixture.work, "rebase", "-q", "main");
    assert.equal(git(fixture.bare, "rev-parse", "main^{tree}"), git(fixture.work, "rev-parse", "HEAD^{tree}"));
  });

  test("conflicting commits stop the rebase", async () => {
    fixture.commit({ "a.txt": "a\nb\nc\n" }, "initial");
    fixture.checkout("feature", true);
    fixture.commit({ "a.txt": "a\nFEATURE\nc\n" }, "feature");
    fixture.checkout("main");
    fixture.commit({ "a.txt": "a\nMAIN\nc\n" }, "main");
    const reader = gitReader(fixture.work + "/.git");
    const main = git(fixture.work, "rev-parse", "main");
    const feature = git(fixture.work, "rev-parse", "feature");
    const result = await rebaseCommits({ reader, baseSha: main, headSha: feature, mergeBase: await mergeBase(reader, main, feature), committer: { name: "c", email: "c@x" } });
    assert.equal(result.status, "conflict");
  });
});

describe("archives", () => {
  async function collect(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
    return Buffer.from(await new Response(stream).arrayBuffer());
  }

  test("zip and tar.gz contain the tree with modes, symlinks and long paths", async () => {
    const long = "deep/" + "x".repeat(60) + "/" + "y".repeat(60) + ".txt";
    fixture.commit({ "README.md": "# r\n", "bin/run.sh": "#!/bin/sh\necho hi\n", [long]: "long\n", "big.txt": lines(500) }, "files");
    git(fixture.work, "update-index", "--chmod=+x", "bin/run.sh");
    execFileSync("ln", ["-s", "README.md", join(fixture.work, "link")]);
    git(fixture.work, "add", "link");
    git(fixture.work, "commit", "-q", "-m", "exec + link");
    const tree = git(fixture.work, "rev-parse", "HEAD^{tree}");
    const reader = gitReader(fixture.work + "/.git");
    const out = mkdtempSync(join(tmpdir(), "archive-"));
    try {
      const zip = await collect(archiveStream(reader, tree, "zip", "repo-main", new Date("2026-01-02T03:04:05Z")));
      const zipPath = join(out, "a.zip");
      execFileSync("sh", ["-c", `cat > ${zipPath}`], { input: zip });
      const listing = execFileSync("python3", ["-I", "-c", `
import zipfile, sys
z = zipfile.ZipFile(sys.argv[1])
assert z.testzip() is None
for i in z.infolist(): print(i.filename, oct(i.external_attr >> 16))
print(z.read("repo-main/big.txt").count(b"\\n"))
`, zipPath], { encoding: "utf8" });
      assert.match(listing, /repo-main\/bin\/run\.sh 0o100755/);
      assert.match(listing, /repo-main\/link 0o120777/);
      assert.ok(listing.includes(`repo-main/${long}`));
      assert.match(listing, /\n500\n?$/);

      const tgz = await collect(archiveStream(reader, tree, "tar.gz", "repo-main", new Date("2026-01-02T03:04:05Z")));
      const tgzPath = join(out, "a.tar.gz");
      execFileSync("sh", ["-c", `cat > ${tgzPath}`], { input: tgz });
      execFileSync("tar", ["-xzf", tgzPath, "-C", out]);
      assert.equal(readFileSync(join(out, "repo-main", long), "utf8"), "long\n");
      assert.equal(readFileSync(join(out, "repo-main", "big.txt"), "utf8"), lines(500));
      const listed = execFileSync("tar", ["-tvzf", tgzPath], { encoding: "utf8" });
      assert.match(listed, /^-rwxr-xr-x .* repo-main\/bin\/run\.sh$/m);
      assert.match(listed, /^lrwxrwxrwx .* repo-main\/link -> README\.md$/m);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
