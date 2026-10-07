import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { withDevBindings } from "../dev/artifacts-emulator.ts";
import { isBinary } from "../diff.ts";
import { diffTrees } from "../history.ts";
import type { Env, RepoRow } from "../types.ts";
import { chunkFile, embed, scheduleIndex, vectorId, type IndexedChunk } from "./index.ts";

// Keeps a repository's default branch searchable: full-text rows in D1
// (code_fts, for people) and embeddings in Vectorize (semantic search, for
// agents over MCP). Each run moves the index from search_state.indexed_sha to
// the pushed commit, touching only files that changed.

export interface IndexWorkflowParams {
  repoId: number;
  sha: string;
}

const MAX_FILES = 4000;
const MAX_FILE_BYTES = 256 * 1024;
const BATCH = 25;
const SKIP = /(^|\/)(node_modules|vendor|dist|build|\.git|\.next|target|__pycache__)\/|\.(lock|min\.js|min\.css|map|svg|png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|woff2?|ttf|eot|mp[34]|mov|wasm|bin|exe|dll|so|dylib|jar|class|pyc)$|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock)$/i;

interface PlannedFile {
  path: string;
  blob: string;
}

interface Plan {
  upserts: PlannedFile[];
  deletes: string[];
  truncated: boolean;
}

export function indexable(path: string, mode: string | null): boolean {
  if (mode === "120000" || mode === "160000") return false;
  return !SKIP.test(path);
}

async function loadRepo(env: Env, id: number): Promise<RepoRow | null> {
  return env.DB.prepare("SELECT * FROM repositories WHERE id = ?1").bind(id).first<RepoRow>();
}

async function plan(env: Env, repo: RepoRow, sha: string): Promise<Plan> {
  using artifact = await env.ARTIFACTS.get(repo.artifact_name);
  const target = await artifact.readCommit(sha);
  if (!target) throw new Error(`commit ${sha} not found`);
  const state = await env.DB.prepare("SELECT indexed_sha FROM search_state WHERE repo_id = ?1").bind(repo.id).first<{ indexed_sha: string | null }>();
  const previous = state?.indexed_sha ? await artifact.readCommit(state.indexed_sha).catch(() => null) : null;

  const changes = await diffTrees(artifact, previous?.treeHash ?? null, target.treeHash, MAX_FILES, false);
  const upserts: PlannedFile[] = [];
  const deletes = new Set<string>();
  for (const change of changes.files) {
    if (change.newHash && indexable(change.path, change.newMode)) upserts.push({ path: change.path, blob: change.newHash });
    else deletes.add(change.path);
  }
  if (!previous) {
    // Rebuilding from scratch: drop rows for paths that no longer exist.
    const present = new Set(upserts.map((file) => file.path));
    const rows = await env.DB.prepare("SELECT path FROM search_files WHERE repo_id = ?1").bind(repo.id).all<{ path: string }>();
    for (const row of rows.results) if (!present.has(row.path)) deletes.add(row.path);
  }
  return { upserts, deletes: [...deletes], truncated: changes.truncated };
}

interface FileRow {
  path: string;
  blob_sha: string;
  fts_rowid: number | null;
  chunks: number;
}

async function existingRows(env: Env, repoId: number, paths: string[]): Promise<Map<string, FileRow>> {
  const rows = new Map<string, FileRow>();
  for (let i = 0; i < paths.length; i += 50) {
    const slice = paths.slice(i, i + 50);
    const result = await env.DB.prepare(
      `SELECT path, blob_sha, fts_rowid, chunks FROM search_files WHERE repo_id = ?1 AND path IN (${slice.map((_, j) => `?${j + 2}`).join(",")})`
    ).bind(repoId, ...slice).all<FileRow>();
    for (const row of result.results) rows.set(row.path, row);
  }
  return rows;
}

async function staleVectorIds(repoId: number, path: string, from: number, to: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = from; i < to; i++) ids.push(await vectorId(repoId, path, i));
  return ids;
}

/** Index one batch of files: FTS rows and embeddings. */
async function indexBatch(env: Env, repo: RepoRow, files: PlannedFile[]): Promise<number> {
  using artifact = await env.ARTIFACTS.get(repo.artifact_name);
  const existing = await existingRows(env, repo.id, files.map((file) => file.path));
  const statements: D1PreparedStatement[] = [];
  const chunks: IndexedChunk[] = [];
  const staleIds: string[] = [];
  let indexed = 0;

  for (const file of files) {
    const row = existing.get(file.path);
    if (row?.blob_sha === file.blob) continue;
    const blob = await artifact.readBlob(file.blob);
    let content: string | null = null;
    if (blob && blob.size <= MAX_FILE_BYTES) {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (!isBinary(bytes)) content = new TextDecoder().decode(bytes);
    }
    if (row?.fts_rowid != null) statements.push(env.DB.prepare("DELETE FROM code_fts WHERE rowid = ?1").bind(row.fts_rowid));

    const fileChunks = content === null ? [] : chunkFile(file.path, content);
    if (row && row.chunks > fileChunks.length) staleIds.push(...await staleVectorIds(repo.id, file.path, fileChunks.length, row.chunks));
    for (const [index, chunk] of fileChunks.entries()) {
      chunks.push({ ...chunk, id: await vectorId(repo.id, file.path, index), path: file.path, blob: file.blob });
    }

    if (content === null) {
      statements.push(env.DB.prepare(
        `INSERT INTO search_files (repo_id, path, blob_sha, fts_rowid, chunks) VALUES (?1, ?2, ?3, NULL, 0)
         ON CONFLICT (repo_id, path) DO UPDATE SET blob_sha = excluded.blob_sha, fts_rowid = NULL, chunks = 0`
      ).bind(repo.id, file.path, file.blob));
    } else {
      statements.push(env.DB.prepare("INSERT INTO code_fts (path, content, repo_id) VALUES (?1, ?2, ?3)").bind(file.path, content, repo.id));
      statements.push(env.DB.prepare(
        `INSERT INTO search_files (repo_id, path, blob_sha, fts_rowid, chunks) VALUES (?1, ?2, ?3, last_insert_rowid(), ?4)
         ON CONFLICT (repo_id, path) DO UPDATE SET blob_sha = excluded.blob_sha, fts_rowid = excluded.fts_rowid, chunks = excluded.chunks`
      ).bind(repo.id, file.path, file.blob, fileChunks.length));
    }
    indexed++;
  }

  // Embeddings first: a failure retries the step before the D1 rows claim the file is indexed.
  if (chunks.length && env.VECTORIZE && env.AI) {
    for (let i = 0; i < chunks.length; i += 50) {
      const slice = chunks.slice(i, i + 50);
      const vectors = await embed(env, slice.map((chunk) => chunk.text), "document");
      await env.VECTORIZE.upsert(slice.map((chunk, j) => ({
        id: chunk.id,
        values: vectors[j],
        metadata: { repo_id: repo.id, path: chunk.path, start: chunk.start, end: chunk.end, blob: chunk.blob },
      })));
    }
  }
  if (staleIds.length && env.VECTORIZE) await env.VECTORIZE.deleteByIds(staleIds);
  if (statements.length) await env.DB.batch(statements);
  return indexed;
}

async function removeFiles(env: Env, repoId: number, paths: string[]): Promise<void> {
  for (let i = 0; i < paths.length; i += 50) {
    const existing = await existingRows(env, repoId, paths.slice(i, i + 50));
    const ids: string[] = [];
    const statements: D1PreparedStatement[] = [];
    for (const row of existing.values()) {
      if (row.fts_rowid != null) statements.push(env.DB.prepare("DELETE FROM code_fts WHERE rowid = ?1").bind(row.fts_rowid));
      statements.push(env.DB.prepare("DELETE FROM search_files WHERE repo_id = ?1 AND path = ?2").bind(repoId, row.path));
      ids.push(...await staleVectorIds(repoId, row.path, 0, row.chunks));
    }
    if (ids.length && env.VECTORIZE) {
      for (let j = 0; j < ids.length; j += 500) await env.VECTORIZE.deleteByIds(ids.slice(j, j + 500));
    }
    if (statements.length) await env.DB.batch(statements);
  }
}

export class IndexWorkflow extends WorkflowEntrypoint<Env, IndexWorkflowParams> {
  async run(event: WorkflowEvent<IndexWorkflowParams>, step: WorkflowStep): Promise<unknown> {
    const { repoId, sha } = event.payload;
    const env = withDevBindings(this.env);
    const retries = { retries: { limit: 3, delay: "15 seconds" as const, backoff: "exponential" as const } };

    const work = await step.do("plan", retries, async () => {
      const repo = await loadRepo(env, repoId);
      if (!repo) return null;
      return plan(env, repo, sha);
    });
    if (!work) return { skipped: "repository deleted" };

    let indexed = 0;
    for (let i = 0; i < work.upserts.length; i += BATCH) {
      indexed += await step.do(`index ${i}`, retries, async () => {
        const repo = await loadRepo(env, repoId);
        return repo ? indexBatch(env, repo, work.upserts.slice(i, i + BATCH)) : 0;
      });
    }
    if (work.deletes.length) {
      await step.do("remove", retries, async () => {
        await removeFiles(env, repoId, work.deletes);
        return work.deletes.length;
      });
    }

    await step.do("finish", async () => {
      const state = await env.DB.prepare(
        `UPDATE search_state SET indexed_sha = ?2, status = 'idle', error = ?3, updated_at = CURRENT_TIMESTAMP
         WHERE repo_id = ?1 RETURNING target_sha`
      ).bind(repoId, sha, work.truncated ? `Only the first ${MAX_FILES} changed files were indexed` : null).first<{ target_sha: string | null }>();
      // A push that arrived while indexing: catch up to it.
      if (state?.target_sha && state.target_sha !== sha) {
        const repo = await loadRepo(env, repoId);
        if (repo) await scheduleIndex(env, repo, state.target_sha, true);
      }
      return true;
    });
    return { indexed, removed: work.deletes.length, truncated: work.truncated };
  }
}
