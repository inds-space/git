import assert from "node:assert/strict";
import { after, beforeEach, describe, test } from "node:test";
import { fetchPack, listRefs, parseReportStatus, parseV0Advertisement, pktLine, pushRefs } from "../src/gitproto.ts";
import { diffTrees, mergeBase, patchFiles } from "../src/history.ts";
import { buildMergeCommit, planMerge } from "../src/merge.ts";
import { concatBytes, ZERO_SHA } from "../src/objects.ts";
import { Fixture, git, gitReader, startGitServer } from "./helpers.ts";

const TOKEN = "test-token";
const AUTHOR = { name: "Ada", email: "ada@example.com" };
const COMMITTER = { name: "git.inds.space", email: "noreply@inds.space" };

let fixture: Fixture;
let server: Awaited<ReturnType<typeof startGitServer>>;
let remote: { url: string; token: string };

beforeEach(async () => {
  fixture?.cleanup();
  server?.server.close();
  fixture = new Fixture();
  server = await startGitServer(fixture.root, TOKEN);
  remote = { url: `${server.url}/repo.git`, token: TOKEN };
});

after(() => {
  fixture?.cleanup();
  server?.server.close();
});

const base = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";

/** main and feature diverge: different files plus non-overlapping edits to one file. */
function diverge() {
  fixture.commit({ "shared.txt": base, "README.md": "# repo\n" }, "initial");
  fixture.push("main");
  fixture.checkout("feature", true);
  fixture.commit({ "shared.txt": base.replace("line 25\n", "line 25 (feature)\n"), "feature.txt": "feature\n" }, "feature work");
  fixture.commit({ "docs/guide.md": "guide\n" }, "more feature work");
  fixture.push("feature");
  fixture.checkout("main");
  fixture.commit({ "shared.txt": base.replace("line 2\n", "line 2 (main)\n"), "README.md": null }, "main work");
  fixture.push("main");
  return {
    main: git(fixture.bare, "rev-parse", "main"),
    feature: git(fixture.bare, "rev-parse", "feature"),
  };
}

describe("smart http client", () => {
  test("ref discovery requires the bearer token and reports HEAD", async () => {
    const tips = diverge();
    git(fixture.bare, "tag", "-a", "v1", "-m", "v1", tips.main);
    const refs = await listRefs(remote);
    assert.equal(refs.head, "refs/heads/main");
    assert.equal(refs.refs.get("refs/heads/main"), tips.main);
    assert.equal(refs.refs.get("refs/heads/feature"), tips.feature);
    assert.equal(refs.peeled.get("refs/tags/v1"), tips.main);
    await assert.rejects(listRefs({ ...remote, token: "wrong" }), /HTTP 401/);
  });

  test("protocol v2 servers are handled through ls-refs", async () => {
    const tips = diverge();
    const v2 = await startGitServer(fixture.root, TOKEN, { protocolV2: true });
    try {
      const refs = await listRefs({ url: `${v2.url}/repo.git`, token: TOKEN });
      assert.deepEqual(v2.requests, ["GET /repo.git/info/refs?service=git-upload-pack", "POST /repo.git/git-upload-pack"]);
      assert.equal(refs.head, "refs/heads/main");
      assert.equal(refs.refs.get("refs/heads/feature"), tips.feature);
    } finally {
      v2.server.close();
    }
    const advertisement = concatBytes([pktLine("# service=git-upload-pack\n"), new TextEncoder().encode("0000"), pktLine("version 2\n")]);
    assert.equal(parseV0Advertisement(advertisement), "v2");
  });

  for (const protocolV2 of [false, true]) {
    test(`fetchPack copies a fork's commits into another repository (${protocolV2 ? "v2" : "v0"})`, async () => {
      const tips = diverge();
      // A second bare repository that has main but not feature, like a PR base.
      const target = `${fixture.root}/target.git`;
      git(fixture.root, "clone", "-q", "--bare", "--single-branch", "--branch", "main", fixture.bare, target);
      const source = await startGitServer(fixture.root, TOKEN, { protocolV2 });
      try {
        const pack = await fetchPack({ url: `${source.url}/repo.git`, token: TOKEN }, [tips.feature], [tips.main]);
        const pushed = await pushRefs({ url: `${source.url}/target.git`, token: TOKEN }, [{ ref: "refs/pull/1/head", old: ZERO_SHA, new: tips.feature }], pack);
        assert.equal(pushed.ok, true, JSON.stringify([...pushed.refs, pushed.unpackError]));
        assert.equal(git(target, "rev-parse", "refs/pull/1/head"), tips.feature);
        git(target, "fsck", "--strict", "--no-dangling");
      } finally {
        source.server.close();
      }
    });
  }

  test("report-status parsing", () => {
    const update = { ref: "refs/heads/main", old: ZERO_SHA, new: "a".repeat(40) };
    const ok = concatBytes([pktLine("unpack ok\n"), pktLine("ok refs/heads/main\n"), new TextEncoder().encode("0000")]);
    assert.equal(parseReportStatus(ok, [update]).ok, true);
    const ng = concatBytes([pktLine("unpack ok\n"), pktLine("ng refs/heads/main fetch first\n"), new TextEncoder().encode("0000")]);
    const result = parseReportStatus(ng, [update]);
    assert.equal(result.ok, false);
    assert.equal(result.refs.get("refs/heads/main"), "fetch first");
  });
});

describe("history", () => {
  test("merge base, tree diff and patches", async () => {
    const tips = diverge();
    const reader = gitReader(fixture.bare);
    const expected = git(fixture.bare, "merge-base", "main", "feature");
    assert.equal(await mergeBase(reader, tips.main, tips.feature), expected);
    assert.equal(await mergeBase(reader, expected, tips.feature), expected);

    const baseTree = git(fixture.bare, "rev-parse", `${expected}^{tree}`);
    const headTree = git(fixture.bare, "rev-parse", `${tips.feature}^{tree}`);
    const changes = await diffTrees(reader, baseTree, headTree);
    assert.deepEqual(changes.files.map((file) => [file.path, file.status]), [
      ["docs/guide.md", "added"],
      ["feature.txt", "added"],
      ["shared.txt", "modified"],
    ]);
    const patches = await patchFiles(reader, changes.files);
    const shared = patches.files.find((file) => file.path === "shared.txt")!;
    assert.equal(shared.additions, 1);
    assert.equal(shared.deletions, 1);
    assert.equal(shared.hunks[0].oldStart, 22);
  });

  test("merge base with criss-cross history matches git", async () => {
    fixture.commit({ "a": "1\n" }, "root");
    fixture.checkout("side", true);
    fixture.commit({ "b": "1\n" }, "side 1");
    fixture.checkout("main");
    fixture.commit({ "c": "1\n" }, "main 1");
    git(fixture.work, "merge", "-q", "--no-edit", "side");
    fixture.checkout("side");
    fixture.commit({ "b": "2\n" }, "side 2");
    fixture.checkout("main");
    fixture.commit({ "c": "2\n" }, "main 2");
    fixture.push("main", "side");
    const reader = gitReader(fixture.bare);
    const main = git(fixture.bare, "rev-parse", "main");
    const side = git(fixture.bare, "rev-parse", "side");
    assert.equal(await mergeBase(reader, main, side), git(fixture.bare, "merge-base", "main", "side"));
  });
});

describe("merging pull requests", () => {
  test("merge commit: clean three-way merge pushed over smart http", async () => {
    const tips = diverge();
    const reader = gitReader(fixture.bare);
    const plan = await planMerge(reader, tips.main, tips.feature);
    assert.equal(plan.status, "clean");
    if (plan.status !== "clean") return;
    assert.equal(plan.fastForward, false);

    const commit = await buildMergeCommit({
      plan, method: "merge", baseSha: tips.main, headSha: tips.feature,
      author: AUTHOR, committer: COMMITTER, message: "Merge pull request #1 from feature",
    });
    const result = await pushRefs(remote, [{ ref: "refs/heads/main", old: tips.main, new: commit.sha }], commit.pack);
    assert.equal(result.ok, true, JSON.stringify([...result.refs]));
    assert.equal(git(fixture.bare, "rev-parse", "main"), commit.sha);
    assert.equal(git(fixture.bare, "rev-parse", "main^1"), tips.main);
    assert.equal(git(fixture.bare, "rev-parse", "main^2"), tips.feature);
    git(fixture.bare, "fsck", "--strict", "--no-dangling");

    // Same result as git's own merge.
    const expectedTree = git(fixture.bare, "merge-tree", "--write-tree", tips.main, tips.feature);
    assert.equal(git(fixture.bare, "rev-parse", "main^{tree}"), expectedTree);
    const shared = git(fixture.bare, "show", "main:shared.txt");
    assert.match(shared, /line 2 \(main\)/);
    assert.match(shared, /line 25 \(feature\)/);
    assert.throws(() => git(fixture.bare, "show", "main:README.md"));
  });

  test("squash merge creates one commit with the merged tree", async () => {
    const tips = diverge();
    const reader = gitReader(fixture.bare);
    const plan = await planMerge(reader, tips.main, tips.feature);
    assert.equal(plan.status, "clean");
    if (plan.status !== "clean") return;
    const commit = await buildMergeCommit({
      plan, method: "squash", baseSha: tips.main, headSha: tips.feature,
      author: AUTHOR, committer: COMMITTER, message: "Feature (#1)\n\n* feature work",
    });
    const result = await pushRefs(remote, [{ ref: "refs/heads/main", old: tips.main, new: commit.sha }], commit.pack);
    assert.equal(result.ok, true);
    assert.equal(git(fixture.bare, "rev-list", "--count", "main"), "3");
    assert.equal(git(fixture.bare, "log", "-1", "--format=%an <%ae>|%cn|%s", "main"), "Ada <ada@example.com>|git.inds.space|Feature (#1)");
    git(fixture.bare, "fsck", "--strict", "--no-dangling");
  });

  test("fast-forwardable branches still get a merge commit and an unchanged head tree", async () => {
    fixture.commit({ "a.txt": "a\n" }, "initial");
    fixture.push("main");
    fixture.checkout("feature", true);
    fixture.commit({ "b.txt": "b\n" }, "feature");
    fixture.push("feature");
    const mainSha = git(fixture.bare, "rev-parse", "main");
    const featureSha = git(fixture.bare, "rev-parse", "feature");
    const plan = await planMerge(gitReader(fixture.bare), mainSha, featureSha);
    assert.equal(plan.status, "clean");
    if (plan.status !== "clean") return;
    assert.equal(plan.fastForward, true);
    const commit = await buildMergeCommit({ plan, method: "merge", baseSha: mainSha, headSha: featureSha, author: AUTHOR, committer: COMMITTER, message: "Merge" });
    assert.equal((await pushRefs(remote, [{ ref: "refs/heads/main", old: mainSha, new: commit.sha }], commit.pack)).ok, true);
    assert.equal(git(fixture.bare, "rev-parse", "main^{tree}"), git(fixture.bare, "rev-parse", "feature^{tree}"));
  });

  test("conflicts are reported and nothing is pushed", async () => {
    fixture.commit({ "x.txt": "a\nb\nc\n", "gone.txt": "1\n" }, "initial");
    fixture.push("main");
    fixture.checkout("feature", true);
    fixture.commit({ "x.txt": "a\nFEATURE\nc\n", "gone.txt": "2\n" }, "feature");
    fixture.push("feature");
    fixture.checkout("main");
    fixture.commit({ "x.txt": "a\nMAIN\nc\n", "gone.txt": null }, "main");
    fixture.push("main");
    const plan = await planMerge(gitReader(fixture.bare), git(fixture.bare, "rev-parse", "main"), git(fixture.bare, "rev-parse", "feature"));
    assert.equal(plan.status, "conflict");
    if (plan.status === "conflict") assert.deepEqual(plan.conflicts.sort(), ["gone.txt", "x.txt"]);
  });

  test("already merged branches are up to date", async () => {
    const tips = diverge();
    const plan = await planMerge(gitReader(fixture.bare), tips.feature, git(fixture.bare, "merge-base", "main", "feature"));
    assert.equal(plan.status, "up_to_date");
  });

  test("a push with a stale base is rejected instead of overwriting", async () => {
    const tips = diverge();
    const plan = await planMerge(gitReader(fixture.bare), tips.main, tips.feature);
    if (plan.status !== "clean") throw new Error("expected clean merge");
    const commit = await buildMergeCommit({ plan, method: "merge", baseSha: tips.main, headSha: tips.feature, author: AUTHOR, committer: COMMITTER, message: "Merge" });
    // Someone pushes to main first.
    fixture.commit({ "late.txt": "late\n" }, "late push");
    fixture.push("main");
    const result = await pushRefs(remote, [{ ref: "refs/heads/main", old: tips.main, new: commit.sha }], commit.pack);
    assert.equal(result.ok, false);
    assert.notEqual(git(fixture.bare, "rev-parse", "main"), commit.sha);
  });

  test("deleting a branch sends no pack", async () => {
    const tips = diverge();
    const result = await pushRefs(remote, [{ ref: "refs/heads/feature", old: tips.feature, new: ZERO_SHA }], null);
    assert.equal(result.ok, true);
    assert.throws(() => git(fixture.bare, "rev-parse", "--verify", "-q", "refs/heads/feature"));
  });
});
