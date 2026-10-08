import assert from "node:assert/strict";
import { test } from "node:test";
import { mentionedNames } from "../src/agents.ts";
import { lfsPointer } from "../src/browse.ts";
import { concatBytes, ZERO_SHA } from "../src/objects.ts";
import { FLUSH_PKT, parseV0Advertisement, parseV2LsRefs, pktLine, readPushCommands, rewriteHeadV0, rewriteHeadV2 } from "../src/gitproto.ts";
import { handleMcp } from "../src/mcp.ts";
import { overlapping } from "../src/overlaps.ts";
import { fixedIssues } from "../src/pulls.ts";
import { changedRefs } from "../src/push.ts";
import { chunkFile, ftsQuery, vectorId } from "../src/search/index.ts";
import { canPushBranch, globToRegExp } from "../src/tokens.ts";
import type { AuthPrincipal, Env } from "../src/types.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

test("changedRefs reports created, updated and deleted branches and tags only", () => {
  const before = { head: null, refs: new Map([["refs/heads/main", A], ["refs/heads/old", B], ["refs/pull/1/head", A]]), peeled: new Map() };
  const after = { head: null, refs: new Map([["refs/heads/main", B], ["refs/heads/new", C], ["refs/tags/v1", C], ["refs/pull/1/head", B]]), peeled: new Map() };
  const changes = changedRefs(before, after).sort((x, y) => x.ref.localeCompare(y.ref));
  assert.deepEqual(changes, [
    { ref: "refs/heads/main", before: A, after: B },
    { ref: "refs/heads/new", before: ZERO_SHA, after: C },
    { ref: "refs/heads/old", before: B, after: ZERO_SHA },
    { ref: "refs/tags/v1", before: ZERO_SHA, after: C },
  ]);
});

test("ref advertisements keep branches, tags and pull request heads", () => {
  const v0 = concatBytes([
    pktLine("# service=git-upload-pack\n"), FLUSH_PKT,
    pktLine(`${A} HEAD\0multi_ack symref=HEAD:refs/heads/main\n`),
    pktLine(`${A} refs/heads/main\n`),
    pktLine(`${B} refs/pull/3/head\n`),
    pktLine(`${C} refs/notes/commits\n`),
    FLUSH_PKT,
  ]);
  const parsed = parseV0Advertisement(v0);
  assert.notEqual(parsed, "v2");
  if (parsed === "v2") return;
  assert.equal(parsed.head, "refs/heads/main");
  assert.deepEqual([...parsed.refs.keys()], ["refs/heads/main", "refs/pull/3/head"]);

  const v2 = concatBytes([pktLine(`${A} HEAD symref-target:refs/heads/main\n`), pktLine(`${B} refs/pull/9/head\n`), FLUSH_PKT]);
  assert.equal(parseV2LsRefs(v2).refs.get("refs/pull/9/head"), B);
});

test("HEAD rewriting points clones at the forge's default branch", () => {
  const v0 = concatBytes([
    pktLine("# service=git-upload-pack\n"), FLUSH_PKT,
    pktLine(`${A} HEAD\0multi_ack symref=HEAD:refs/heads/main agent=x\n`),
    pktLine(`${A} refs/heads/main\n`),
    pktLine(`${B} refs/heads/trunk\n`),
    FLUSH_PKT,
  ]);
  const rewritten = parseV0Advertisement(rewriteHeadV0(v0, "refs/heads/trunk"));
  assert.notEqual(rewritten, "v2");
  if (rewritten !== "v2") assert.equal(rewritten.head, "refs/heads/trunk");

  const v2 = concatBytes([pktLine(`${A} HEAD symref-target:refs/heads/main\n`), pktLine(`${A} refs/heads/main\n`), pktLine(`${B} refs/heads/trunk\n`), FLUSH_PKT]);
  const text = new TextDecoder().decode(rewriteHeadV2(v2, "refs/heads/trunk"));
  assert.match(text, new RegExp(`${B} HEAD symref-target:refs/heads/trunk`));
});

test("push commands are parsed before the pack streams through", async () => {
  const commands = concatBytes([
    pktLine(`${ZERO_SHA} ${A} refs/heads/feature\0 report-status side-band-64k\n`),
    pktLine(`${A} ${ZERO_SHA} refs/heads/old\n`),
    FLUSH_PKT,
  ]);
  const pack = new TextEncoder().encode("PACK....");
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(commands.slice(0, 20));
      controller.enqueue(concatBytes([commands.slice(20), pack]));
      controller.close();
    },
  });
  const { updates, consumed } = await readPushCommands(stream.getReader());
  assert.deepEqual(updates.map((update) => [update.ref, update.old, update.new]), [
    ["refs/heads/feature", ZERO_SHA, A],
    ["refs/heads/old", A, ZERO_SHA],
  ]);
  assert.ok(consumed.length >= commands.length);
});

test("branch globs limit what a credential may push", () => {
  assert.ok(globToRegExp("agent/*").test("agent/fix"));
  assert.ok(!globToRegExp("agent/*").test("agent/a/b"));
  assert.ok(globToRegExp("agent/**").test("agent/a/b"));
  assert.ok(!globToRegExp("release-1.0").test("release-100"));
  const principal = { token: { branches: ["agent/fixer/**"] } } as unknown as AuthPrincipal;
  assert.ok(canPushBranch(principal, "agent/fixer/issue-1"));
  assert.ok(!canPushBranch(principal, "main"));
  assert.ok(canPushBranch({ token: null } as unknown as AuthPrincipal, "main"));
});

test("mentions ignore code and emails; fixes keywords close issues", () => {
  assert.deepEqual(mentionedNames("@fixer please look, cc @Reviewer-2. not me@example.com or `@code`\n```\n@fenced\n```"), ["fixer", "reviewer-2"]);
  assert.deepEqual(fixedIssues("Fixes #12 and closes #4", "resolved #12; refs #9"), [12, 4]);
});

test("full-text queries need 3+ characters per term and quote safely", () => {
  assert.deepEqual(ftsQuery('greet "hello world" x'), { match: '"greet" AND "hello world"', terms: ["greet", "hello world"] });
  assert.equal(ftsQuery('say"hi"').match, '"say""hi"""');
  assert.throws(() => ftsQuery("ab c"), (error: unknown) => error instanceof Response && error.status === 400);
});

test("files are chunked by lines with their path, and vector ids fit Vectorize", async () => {
  const content = Array.from({ length: 130 }, (_, i) => `line ${i + 1}`).join("\n");
  const chunks = chunkFile("src/a.ts", content);
  assert.deepEqual(chunks.map((chunk) => [chunk.start, chunk.end]), [[1, 60], [61, 120], [121, 130]]);
  assert.ok(chunks[0].text.startsWith("src/a.ts\nline 1\n"));
  assert.deepEqual(chunkFile("blank.txt", "\n\n\n"), []);
  const id = await vectorId(123456, "a/very/long/path/".repeat(40), 39);
  assert.ok(new TextEncoder().encode(id).length <= 64);
  assert.notEqual(await vectorId(1, "a", 0), await vectorId(1, "b", 0));
});

test("overlap matching covers files and directories", () => {
  const files = ["src/app.ts", "src/lib/util.ts", "README.md"];
  assert.deepEqual(overlapping(files, ["src/lib/"]), ["src/lib/util.ts"]);
  assert.deepEqual(overlapping(files, ["src/lib"]), ["src/lib/util.ts"]);
  assert.deepEqual(overlapping(files, ["src/app.ts", "docs/"]), ["src/app.ts"]);
  assert.deepEqual(overlapping(files, []), files);
  assert.deepEqual(overlapping(["srcx/a"], ["src"]), []);
});

test("Git LFS pointers are recognised", () => {
  const oid = "f".repeat(64);
  const pointer = new TextEncoder().encode(`version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize 1234\n`);
  assert.deepEqual(lfsPointer(pointer), { oid, size: 1234 });
  assert.equal(lfsPointer(new TextEncoder().encode("hello")), null);
});

test("MCP: lists tools with schemas and requires a bearer token", async () => {
  const env = {
    ENVIRONMENT: "test",
    FORGE_ORIGIN: "https://git.example",
    TEST_PRINCIPALS: JSON.stringify({ t: { id: "u1", username: "u" } }),
  } as unknown as Env;
  const exec = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const call = (body: unknown, token: string | null = "t") => handleMcp(new Request("https://git.example/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  }), env, exec);

  const denied = await call({ jsonrpc: "2.0", id: 1, method: "tools/list" }, null);
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get("www-authenticate") ?? "", /oauth-protected-resource\/mcp/);

  const listed = await (await call({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json() as any;
  const tools = listed.result.tools as Array<{ name: string; inputSchema: any; annotations: any }>;
  assert.equal(new Set(tools.map((tool) => tool.name)).size, tools.length);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, "object");
    for (const required of tool.inputSchema.required) assert.ok(required in tool.inputSchema.properties, `${tool.name}.${required}`);
  }
  assert.equal(tools.find((tool) => tool.name === "merge_pull_request")?.annotations.readOnlyHint, false);
  assert.equal(tools.find((tool) => tool.name === "semantic_search")?.annotations.readOnlyHint, true);

  const notification = await call({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(notification.status, 202);
  const bad = await (await call({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read_file", arguments: { repo: "nope", path: "x" } } })).json() as any;
  assert.equal(bad.result.isError, true);
});
