import { authenticate, requirePermission } from "../auth.ts";
import { branchRef, readRefs } from "../artifacts.ts";
import { fail, json, pageParams } from "../http.ts";
import { toHex } from "../objects.ts";
import { visibleRepos } from "../profiles.ts";
import { repoPath } from "../repos.ts";
import type { AuthPrincipal, Env, RepoContext, RepoRow } from "../types.ts";

// Code search. People get exact full-text search (D1 FTS5 with a trigram
// tokenizer, so any substring of 3+ characters matches); agents also get
// semantic search over embeddings in Vectorize. Both cover each repository's
// default branch, kept current by IndexWorkflow.

const DEFAULT_MODEL = "@cf/qwen/qwen3-embedding-0.6b";
const QUERY_INSTRUCTION = "Given a question about a codebase, retrieve the source code or documentation that answers it";
const CHUNK_LINES = 60;
const MAX_CHUNKS = 40;
const MAX_CHUNK_CHARS = 4000;
const STALE_MINUTES = 30;

export interface IndexedChunk {
  id: string;
  path: string;
  blob: string;
  start: number;
  end: number;
  text: string;
}

/** Split a file into line ranges for embedding, each prefixed with its path. */
export function chunkFile(path: string, content: string): Array<{ start: number; end: number; text: string }> {
  const lines = content.split("\n");
  const chunks: Array<{ start: number; end: number; text: string }> = [];
  for (let i = 0; i < lines.length && chunks.length < MAX_CHUNKS; i += CHUNK_LINES) {
    const slice = lines.slice(i, i + CHUNK_LINES);
    const body = slice.join("\n");
    if (!body.trim()) continue;
    chunks.push({ start: i + 1, end: i + slice.length, text: `${path}\n${body}`.slice(0, MAX_CHUNK_CHARS) });
  }
  return chunks;
}

/** Stable Vectorize id (at most 64 bytes) for chunk `index` of `path`. */
export async function vectorId(repoId: number, path: string, index: number): Promise<string> {
  const digest = toHex(new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(path)))).slice(0, 24);
  return `${repoId}:${digest}:${index}`;
}

export async function embed(env: Env, texts: string[], kind: "document" | "query"): Promise<number[][]> {
  const model = (env.EMBEDDING_MODEL || DEFAULT_MODEL) as Parameters<Ai["run"]>[0];
  const input = kind === "query" && model === DEFAULT_MODEL ? { queries: texts, instruction: QUERY_INSTRUCTION } : { text: texts };
  const output = (await env.AI.run(model, input as never)) as { data?: number[][] };
  if (!output?.data || output.data.length !== texts.length) throw new Error("embedding model returned no vectors");
  return output.data;
}

// Index scheduling.

export async function scheduleIndex(env: Env, repo: RepoRow, sha: string, force = false): Promise<void> {
  if (repo.kind !== "repo" || !env.INDEXER) return;
  const state = await env.DB.prepare(
    `SELECT status, indexed_sha, updated_at > datetime('now', '-${STALE_MINUTES} minutes') AS fresh FROM search_state WHERE repo_id = ?1`
  ).bind(repo.id).first<{ status: string; indexed_sha: string | null; fresh: number }>();
  if (state?.indexed_sha === sha && state.status !== "indexing") return;
  if (state?.status === "indexing" && state.fresh && !force) {
    // The running workflow picks the new target up when it finishes.
    await env.DB.prepare("UPDATE search_state SET target_sha = ?2, branch = ?3 WHERE repo_id = ?1").bind(repo.id, sha, repo.default_branch).run();
    return;
  }
  await env.DB.prepare(
    `INSERT INTO search_state (repo_id, branch, target_sha, status, updated_at) VALUES (?1, ?2, ?3, 'indexing', CURRENT_TIMESTAMP)
     ON CONFLICT (repo_id) DO UPDATE SET branch = excluded.branch, target_sha = excluded.target_sha, status = 'indexing',
       error = NULL, updated_at = CURRENT_TIMESTAMP`
  ).bind(repo.id, repo.default_branch, sha).run();
  try {
    await env.INDEXER.create({ id: `idx-${repo.id}-${sha.slice(0, 12)}-${Date.now().toString(36)}`, params: { repoId: repo.id, sha } });
  } catch (error) {
    await env.DB.prepare("UPDATE search_state SET status = 'failed', error = ?2 WHERE repo_id = ?1").bind(repo.id, String(error).slice(0, 500)).run();
    throw error;
  }
}

/** Vector ids of a repository, read before its search rows are deleted. */
export async function repoVectorIds(env: Env, repoId: number): Promise<string[]> {
  const rows = await env.DB.prepare("SELECT path, chunks FROM search_files WHERE repo_id = ?1 AND chunks > 0").bind(repoId).all<{ path: string; chunks: number }>();
  const ids: string[] = [];
  for (const row of rows.results) for (let i = 0; i < row.chunks; i++) ids.push(await vectorId(repoId, row.path, i));
  return ids;
}

export async function deleteVectors(env: Env, ids: string[]): Promise<void> {
  if (!env.VECTORIZE) return;
  for (let i = 0; i < ids.length; i += 500) await env.VECTORIZE.deleteByIds(ids.slice(i, i + 500));
}

export async function indexStatus(ctx: RepoContext): Promise<Response> {
  const state = await ctx.env.DB.prepare(
    "SELECT branch, indexed_sha, target_sha, status, error, updated_at FROM search_state WHERE repo_id = ?1"
  ).bind(ctx.repo.id).first();
  const files = await ctx.env.DB.prepare("SELECT COUNT(*) AS files, COALESCE(SUM(chunks), 0) AS chunks FROM search_files WHERE repo_id = ?1")
    .bind(ctx.repo.id).first<{ files: number; chunks: number }>();
  return json({ index: state ?? { status: "never_indexed" }, files: files?.files ?? 0, chunks: files?.chunks ?? 0 });
}

export async function reindex(ctx: RepoContext): Promise<Response> {
  requirePermission(ctx, "admin");
  const sha = (await readRefs(ctx.env, ctx.repo)).refs.get(branchRef(ctx.repo.default_branch));
  if (!sha) throw fail(409, "The default branch has no commits to index");
  // Rebuild from scratch: forget what was indexed so every file is reconsidered.
  await ctx.env.DB.prepare("UPDATE search_state SET indexed_sha = NULL WHERE repo_id = ?1").bind(ctx.repo.id).run();
  await ctx.env.DB.prepare("UPDATE search_files SET blob_sha = '' WHERE repo_id = ?1").bind(ctx.repo.id).run();
  await scheduleIndex(ctx.env, ctx.repo, sha, true);
  return json({ scheduled: sha }, { status: 202 });
}

// Full-text search.

export interface CodeMatch {
  repository: string;
  path: string;
  lines: Array<{ line: number; text: string }>;
}

/** FTS5 query for a free-text search: every term (3+ characters) must appear. */
export function ftsQuery(input: string): { match: string; terms: string[] } {
  const terms: string[] = [];
  for (const raw of input.match(/"[^"]+"|\S+/g) ?? []) {
    const term = raw.startsWith('"') && raw.endsWith('"') && raw.length > 1 ? raw.slice(1, -1) : raw;
    if ([...term].length >= 3) terms.push(term);
  }
  if (!terms.length) throw fail(400, "Search terms need at least 3 characters");
  return { match: terms.slice(0, 8).map((term) => `"${term.replace(/"/g, '""')}"`).join(" AND "), terms: terms.slice(0, 8) };
}

function matchingLines(content: string, terms: string[], limit = 5): Array<{ line: number; text: string }> {
  const needles = terms.map((term) => term.toLowerCase());
  const out: Array<{ line: number; text: string }> = [];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length && out.length < limit; i++) {
    const lower = lines[i].toLowerCase();
    if (needles.some((needle) => lower.includes(needle))) out.push({ line: i + 1, text: lines[i].slice(0, 300) });
  }
  return out;
}

/** Repositories a token is limited to, as a SQL condition on alias r. */
function tokenRepoFilter(principal: AuthPrincipal | null, start: number): { sql: string; params: string[] } {
  const repos = principal?.token?.repositories;
  if (!repos) return { sql: "", params: [] };
  if (!repos.length) return { sql: " AND 0", params: [] };
  return { sql: ` AND lower(r.owner_slug || '/' || r.name) IN (${repos.map((_, i) => `?${start + i}`).join(",")})`, params: repos };
}

async function runCodeSearch(
  env: Env,
  where: { sql: string; params: Array<string | number> },
  query: string,
  url: URL
): Promise<Response> {
  const { match, terms } = ftsQuery(query);
  const { page, perPage, offset } = pageParams(url, 20, 50);
  const path = url.searchParams.get("path");
  const extension = url.searchParams.get("extension");
  const extra: string[] = [];
  const params: Array<string | number> = [match, ...where.params];
  if (path) {
    params.push(`${path.replace(/[%_\\]/g, "\\$&").replace(/\/$/, "")}%`);
    extra.push(` AND f.path LIKE ?${params.length} ESCAPE '\\'`);
  }
  if (extension) {
    params.push(`%.${extension.replace(/^\./, "").replace(/[%_\\]/g, "\\$&")}`);
    extra.push(` AND f.path LIKE ?${params.length} ESCAPE '\\'`);
  }
  params.push(perPage + 1, offset);
  const rows = await env.DB.prepare(
    `SELECT f.path, f.content, r.owner_slug, r.name FROM code_fts f JOIN repositories r ON r.id = f.repo_id
     WHERE code_fts MATCH ?1 AND ${where.sql}${extra.join("")}
     ORDER BY rank LIMIT ?${params.length - 1} OFFSET ?${params.length}`
  ).bind(...params).all<{ path: string; content: string; owner_slug: string; name: string }>();
  const results: CodeMatch[] = rows.results.slice(0, perPage).map((row) => ({
    repository: repoPath(row),
    path: row.path,
    lines: matchingLines(row.content, terms),
  }));
  return json({ query, page, results, hasMore: rows.results.length > perPage });
}

/** GET /api/repos/:owner/:name/search/code?q= */
export async function searchRepoCode(ctx: RepoContext): Promise<Response> {
  const q = (ctx.url.searchParams.get("q") ?? "").trim();
  if (!q) throw fail(400, "q is required");
  return runCodeSearch(ctx.env, { sql: "r.id = ?2", params: [ctx.repo.id] }, q, ctx.url);
}

/** GET /api/search/code?q= across every repository the caller can read. */
export async function searchAllCode(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") ?? "").trim();
  if (!q) throw fail(400, "q is required");
  const principal = await authenticate(request, env);
  const visible = visibleRepos(principal, 2);
  const limited = tokenRepoFilter(principal, 2 + visible.params.length);
  return runCodeSearch(env, { sql: `${visible.sql}${limited.sql}`, params: [...visible.params, ...limited.params] }, q, url);
}

// Semantic search.

export interface SemanticMatch {
  repository: string;
  path: string;
  start_line: number;
  end_line: number;
  score: number;
  text: string | null;
}

export async function semanticSearch(env: Env, repos: RepoRow[], query: string, topK = 10): Promise<SemanticMatch[]> {
  if (!env.VECTORIZE || !env.AI) throw fail(501, "Semantic search is not configured");
  if (!repos.length) return [];
  const [vector] = await embed(env, [query.slice(0, 2000)], "query");
  const byId = new Map(repos.map((repo) => [repo.id, repo]));
  const result = await env.VECTORIZE.query(vector, {
    topK: Math.min(Math.max(topK, 1), 20),
    returnMetadata: "all",
    filter: repos.length === 1 ? { repo_id: repos[0].id } : { repo_id: { $in: repos.slice(0, 50).map((repo) => repo.id) } },
  });

  const matches: SemanticMatch[] = [];
  for (const match of result.matches) {
    const meta = match.metadata as { repo_id: number; path: string; start: number; end: number; blob: string } | undefined;
    const repo = meta ? byId.get(Number(meta.repo_id)) : undefined;
    if (!meta || !repo) continue;
    let text: string | null = null;
    try {
      using artifact = await env.ARTIFACTS.get(repo.artifact_name);
      const blob = await artifact.readBlob(meta.blob);
      if (blob) text = (await blob.text()).split("\n").slice(meta.start - 1, meta.end).join("\n");
    } catch {
      // The snippet is a convenience; the location is still useful.
    }
    matches.push({ repository: repoPath(repo), path: meta.path, start_line: meta.start, end_line: meta.end, score: match.score, text });
  }
  return matches;
}

/** GET /api/repos/:owner/:name/search/semantic?q= */
export async function searchRepoSemantic(ctx: RepoContext): Promise<Response> {
  const q = (ctx.url.searchParams.get("q") ?? "").trim();
  if (!q) throw fail(400, "q is required");
  const limit = Number(ctx.url.searchParams.get("limit") ?? 10);
  return json({ query: q, results: await semanticSearch(ctx.env, [ctx.repo], q, Number.isFinite(limit) ? limit : 10) });
}
