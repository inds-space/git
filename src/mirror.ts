import { requireArea, requirePermission } from "./auth.ts";
import { fail, json, readJson } from "./http.ts";
import { BODY_MAX, DISCUSSION_CATEGORIES, TITLE_MAX } from "./threads.ts";
import type { RepoContext } from "./types.ts";
import { slugify } from "./wiki.ts";

// Mirror import (POST /api/repos/{owner}/{repo}/mirror). An admin of the
// repository upserts issues, pull requests, discussions, releases and wiki
// pages from the source forge with their original numbers, authors and dates.
// Every thread arrives complete (all its comments and reviews), so comments
// and reviews missing from a re-import were deleted at the source.
//
// Nothing here emits webhooks or dispatches agents: mirrored text is other
// people's words, not instructions to this forge.

const MAX_REQUEST = 8 * 1024 * 1024;
const MAX_THREADS = 50;
/** json_each payloads stay well under D1's 2 MB value limit. */
const CHUNK = 512 * 1024;
const WIKI_MAX = 256 * 1024;
const SHA = /^[0-9a-f]{40}$/;
const WIKI_SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;

const TABLES = {
  issue: { table: "issues", comments: "issue_comments", fk: "issue_id" },
  discussion: { table: "discussions", comments: "discussion_comments", fk: "discussion_id" },
  pull: { table: "pull_requests", comments: "pull_request_comments", fk: "pull_request_id" },
} as const;
type Kind = keyof typeof TABLES;

type Row = Record<string, string | number | null>;

export async function importMirror(ctx: RepoContext): Promise<Response> {
  requirePermission(ctx, "admin");
  requireArea(ctx, "admin");
  const input = await readJson<{ source: unknown; threads: unknown; releases: unknown; wiki: unknown }>(ctx.request, MAX_REQUEST);
  const db = ctx.env.DB;
  const statements: D1PreparedStatement[] = [];

  if (input.source !== undefined) {
    const source = str(input.source, 500);
    if (!/^https:\/\/\S+$/.test(source)) throw fail(400, "source must be an https URL");
    statements.push(db.prepare("UPDATE repositories SET mirror_of = ?1 WHERE id = ?2").bind(source, ctx.repo.id));
  }

  const threads = list(input.threads, "threads", MAX_THREADS);
  for (const thread of threads) statements.push(...threadStatements(ctx, thread as Record<string, unknown>));

  if (input.wiki !== undefined) statements.push(...wikiStatements(ctx, list(input.wiki, "wiki", 5000)));

  let removedAssets: string[] = [];
  if (input.releases !== undefined) {
    const releases = list(input.releases, "releases", 5000).map((value) => releaseRow(value as Record<string, unknown>));
    const tags = JSON.stringify(releases.map((release) => release.tag));
    // input.releases is the complete set: releases deleted at the source go, with their files.
    const gone = await db.prepare(
      `SELECT a.r2_key FROM release_assets a JOIN releases r ON r.id = a.release_id
       WHERE r.repo_id = ?1 AND r.tag NOT IN (SELECT value FROM json_each(?2))`
    ).bind(ctx.repo.id, tags).all<{ r2_key: string }>();
    removedAssets = gone.results.map((row) => row.r2_key);
    statements.push(db.prepare("DELETE FROM releases WHERE repo_id = ?1 AND tag NOT IN (SELECT value FROM json_each(?2))").bind(ctx.repo.id, tags));
    for (const rows of chunks(releases)) {
      statements.push(db.prepare(
        `INSERT INTO releases (repo_id, tag, name, body, draft, prerelease, target_sha, author_id, author_name, created_at, published_at)
         SELECT ?1, ${pick(["tag", "name", "body", "draft", "prerelease", "target_sha", "author_id", "author_name", "created_at", "published_at"])}
         FROM json_each(?2) WHERE true
         ON CONFLICT (repo_id, tag) DO UPDATE SET name = excluded.name, body = excluded.body, draft = excluded.draft,
           prerelease = excluded.prerelease, target_sha = excluded.target_sha, author_id = excluded.author_id,
           author_name = excluded.author_name, created_at = excluded.created_at, published_at = excluded.published_at`
      ).bind(ctx.repo.id, rows));
    }
  }

  if (statements.length) await db.batch(statements);
  if (removedAssets.length) await ctx.env.STORAGE.delete(removedAssets);

  const releases = await db.prepare(
    `SELECT r.id, r.tag, (SELECT json_group_array(json_object('name', a.name, 'size', a.size))
       FROM release_assets a WHERE a.release_id = r.id) AS assets
     FROM releases r WHERE r.repo_id = ?1 ORDER BY r.id`
  ).bind(ctx.repo.id).all<{ id: number; tag: string; assets: string }>();
  return json({
    threads: threads.length,
    releases: releases.results.map((row) => ({ id: row.id, tag: row.tag, assets: JSON.parse(row.assets) })),
  });
}

function threadStatements(ctx: RepoContext, input: Record<string, unknown>): D1PreparedStatement[] {
  const db = ctx.env.DB;
  const kind = input.kind as Kind;
  if (!(kind in TABLES)) throw fail(400, "thread kind must be issue, pull or discussion");
  const number = Number(input.number);
  if (!Number.isSafeInteger(number) || number < 1) throw fail(400, "thread number must be a positive integer");
  const { table, comments, fk } = TABLES[kind];
  const repoId = ctx.repo.id;
  const threadId = `(SELECT id FROM ${table} WHERE repo_id = ?1 AND number = ?2)`;

  const state = str(input.state, 20);
  if (!(kind === "pull" ? ["open", "closed", "merged"] : ["open", "closed"]).includes(state)) throw fail(400, `invalid state for ${kind} #${number}`);
  const columns: Row = {
    ...author(input.author),
    title: str(input.title, TITLE_MAX) || `#${number}`,
    body: str(input.body, BODY_MAX),
    state,
    created_at: time(input.createdAt),
    updated_at: time(input.updatedAt ?? input.createdAt),
    closed_at: state === "open" ? null : optionalTime(input.closedAt ?? input.mergedAt),
  };
  if (kind === "discussion") {
    const category = str(input.category, 50);
    columns.category = (DISCUSSION_CATEGORIES as readonly string[]).includes(category) ? category : "general";
  }
  if (kind === "pull") {
    Object.assign(columns, {
      base_branch: str(input.base, 255) || "main",
      head_branch: str(input.head, 255) || `pull/${number}`,
      base_sha: sha(input.baseSha),
      head_sha: sha(input.headSha),
      merged_sha: sha(input.mergedSha),
      merged_at: optionalTime(input.mergedAt),
      merged_by: input.mergedBy ? str(input.mergedBy, 100) : null,
      // Recomputed from base_sha and head_sha when a diff is viewed.
      merge_base_sha: null,
      draft: input.draft ? 1 : 0,
    });
  }

  const statements: D1PreparedStatement[] = [];
  // Issues, pull requests and discussions share one number sequence; a number
  // that moved kind at the source (issue converted to a discussion) moves here too.
  for (const other of Object.values(TABLES)) {
    if (other.table !== table) statements.push(db.prepare(`DELETE FROM ${other.table} WHERE repo_id = ?1 AND number = ?2`).bind(repoId, number));
  }
  const names = Object.keys(columns);
  statements.push(db.prepare(
    `INSERT INTO ${table} (repo_id, number, ${names.join(", ")}) VALUES (?1, ?2, ${names.map((_, i) => `?${i + 3}`).join(", ")})
     ON CONFLICT (repo_id, number) DO UPDATE SET ${names.map((name) => `${name} = excluded.${name}`).join(", ")}`
  ).bind(repoId, number, ...Object.values(columns)));

  if (kind === "pull") {
    const reviews = list(input.reviews ?? [], "reviews", 10000).map((value) => {
      const review = value as Record<string, unknown>;
      const reviewState = str(review.state, 30);
      return {
        external_id: id(review.id),
        ...author(review.author),
        state: ["approved", "changes_requested"].includes(reviewState) ? reviewState : "commented",
        body: str(review.body, BODY_MAX),
        commit_sha: sha(review.commitSha),
        created_at: time(review.createdAt),
      };
    });
    statements.push(db.prepare(
      `DELETE FROM pull_request_reviews WHERE pull_request_id = ${threadId} AND external_id IS NOT NULL
         AND external_id NOT IN (SELECT value FROM json_each(?3))`
    ).bind(repoId, number, JSON.stringify(reviews.map((review) => review.external_id))));
    for (const rows of chunks(reviews)) {
      statements.push(db.prepare(
        `INSERT INTO pull_request_reviews (pull_request_id, external_id, author_id, author_name, state, body, commit_sha, created_at)
         SELECT ${threadId}, ${pick(["external_id", "author_id", "author_name", "state", "body", "commit_sha", "created_at"])}
         FROM json_each(?3) WHERE true
         ON CONFLICT (pull_request_id, external_id) WHERE external_id IS NOT NULL DO UPDATE SET
           author_id = excluded.author_id, author_name = excluded.author_name, state = excluded.state,
           body = excluded.body, commit_sha = excluded.commit_sha, created_at = excluded.created_at`
      ).bind(repoId, number, rows));
    }
  }

  const replies: Array<{ id: string; reply: string }> = [];
  const commentRows = list(input.comments ?? [], "comments", 20000).map((value) => {
    const comment = value as Record<string, unknown>;
    const row: Row = {
      external_id: id(comment.id),
      ...author(comment.author),
      body: str(comment.body, BODY_MAX),
      created_at: time(comment.createdAt),
      updated_at: time(comment.updatedAt ?? comment.createdAt),
    };
    if (kind === "pull") {
      const line = Number(comment.line);
      Object.assign(row, {
        path: comment.path ? str(comment.path, 1000) : null,
        line: Number.isSafeInteger(line) && line > 0 ? line : null,
        side: comment.side === "old" ? "old" : comment.path ? "new" : null,
        commit_sha: sha(comment.commitSha),
        review: comment.reviewId == null ? null : id(comment.reviewId),
      });
      if (comment.inReplyTo != null) replies.push({ id: row.external_id as string, reply: id(comment.inReplyTo) });
    }
    return row;
  });
  statements.push(db.prepare(
    `DELETE FROM ${comments} WHERE ${fk} = ${threadId} AND external_id IS NOT NULL
       AND external_id NOT IN (SELECT value FROM json_each(?3))`
  ).bind(repoId, number, JSON.stringify(commentRows.map((row) => row.external_id))));
  const shared = ["external_id", "author_id", "author_name", "body", "created_at", "updated_at"];
  const pullOnly = kind === "pull" ? ["path", "line", "side", "commit_sha"] : [];
  for (const rows of chunks(commentRows)) {
    const review = kind === "pull"
      ? `, (SELECT r.id FROM pull_request_reviews r WHERE r.pull_request_id = ${threadId} AND r.external_id = json_extract(value, '$.review'))`
      : "";
    statements.push(db.prepare(
      `INSERT INTO ${comments} (${fk}, ${[...shared, ...pullOnly].join(", ")}${kind === "pull" ? ", review_id" : ""})
       SELECT ${threadId}, ${pick([...shared, ...pullOnly])}${review}
       FROM json_each(?3) WHERE true
       ON CONFLICT (${fk}, external_id) WHERE external_id IS NOT NULL DO UPDATE SET
         ${[...shared.slice(1), ...pullOnly, ...(kind === "pull" ? ["review_id"] : [])].map((name) => `${name} = excluded.${name}`).join(", ")}`
    ).bind(repoId, number, rows));
  }
  if (kind === "pull") {
    // Replies point at forge comment ids, known only once every comment of the thread is in.
    statements.push(db.prepare(
      `UPDATE pull_request_comments SET in_reply_to = (
         SELECT p.id FROM pull_request_comments p
         WHERE p.pull_request_id = pull_request_comments.pull_request_id
           AND p.external_id = (SELECT json_extract(j.value, '$.reply') FROM json_each(?3) j
                                WHERE json_extract(j.value, '$.id') = pull_request_comments.external_id))
       WHERE pull_request_id = ${threadId} AND external_id IS NOT NULL`
    ).bind(repoId, number, JSON.stringify(replies)));
  }
  return statements;
}

/** input is the complete wiki: pages missing from it are removed. */
function wikiStatements(ctx: RepoContext, pages: unknown[]): D1PreparedStatement[] {
  const rows = new Map<string, Row>();
  for (const value of pages) {
    const page = value as Record<string, unknown>;
    const title = str(page.title, 200);
    const slug = page.slug ? str(page.slug, 100) : slugify(title);
    if (!WIKI_SLUG.test(slug)) continue; // titles without a single letter or digit have no slug
    rows.set(slug, { slug, title: title || slug, content: str(page.content, WIKI_MAX), ...author(page.author), updated_at: time(page.updatedAt) });
  }
  const db = ctx.env.DB;
  const statements = [
    db.prepare("DELETE FROM wiki_pages WHERE repo_id = ?1 AND slug NOT IN (SELECT value FROM json_each(?2))").bind(ctx.repo.id, JSON.stringify([...rows.keys()])),
  ];
  for (const chunk of chunks([...rows.values()])) {
    statements.push(db.prepare(
      `INSERT INTO wiki_pages (repo_id, slug, title, content, author_id, author_name, updated_at)
       SELECT ?1, ${pick(["slug", "title", "content", "author_id", "author_name", "updated_at"])} FROM json_each(?2) WHERE true
       ON CONFLICT (repo_id, slug) DO UPDATE SET title = excluded.title, content = excluded.content,
         author_id = excluded.author_id, author_name = excluded.author_name, updated_at = excluded.updated_at`
    ).bind(ctx.repo.id, chunk));
  }
  return statements;
}

function releaseRow(input: Record<string, unknown>): Row {
  const tag = str(input.tag, 255);
  if (!tag) throw fail(400, "release tag is required");
  return {
    tag,
    name: str(input.name, 255),
    body: str(input.body, BODY_MAX),
    draft: input.draft ? 1 : 0,
    prerelease: input.prerelease ? 1 : 0,
    target_sha: sha(input.targetSha),
    ...author(input.author),
    created_at: time(input.createdAt),
    published_at: optionalTime(input.publishedAt),
  };
}

// ---- input normalization: mirrors truncate oversized text instead of failing the import ----

function str(value: unknown, max: number): string {
  if (value == null) return "";
  if (typeof value !== "string") throw fail(400, "expected a string");
  return value.length > max ? value.slice(0, max) : value;
}

function list(value: unknown, field: string, max: number): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw fail(400, `${field} must be an array`);
  if (value.length > max) throw fail(400, `${field} holds at most ${max} entries per request`);
  return value;
}

function id(value: unknown): string {
  const text = String(value ?? "");
  if (!text || text.length > 100) throw fail(400, "every comment and review needs an id");
  return text;
}

/** Source accounts are not forge users: they get an id no principal can have. */
function author(login: unknown): { author_id: string; author_name: string } {
  const name = str(login, 100) || "ghost";
  return { author_id: `external:${name}`, author_name: name };
}

function sha(value: unknown): string | null {
  return typeof value === "string" && SHA.test(value) ? value : null;
}

/** ISO 8601 -> the "YYYY-MM-DD HH:MM:SS" UTC form CURRENT_TIMESTAMP uses. */
function time(value: unknown): string {
  const parsed = Date.parse(String(value ?? ""));
  if (Number.isNaN(parsed)) throw fail(400, `invalid timestamp: ${String(value)}`);
  return new Date(parsed).toISOString().slice(0, 19).replace("T", " ");
}

function optionalTime(value: unknown): string | null {
  return value == null || value === "" ? null : time(value);
}

/** SELECT list reading these keys from json_each's `value`. */
function pick(keys: string[]): string {
  return keys.map((key) => `json_extract(value, '$.${key}')`).join(", ");
}

/** JSON arrays of rows, each small enough for one bound parameter. */
function chunks(rows: Row[]): string[] {
  const out: string[] = [];
  let current: string[] = [];
  let size = 0;
  for (const row of rows) {
    const encoded = JSON.stringify(row);
    if (current.length && size + encoded.length > CHUNK) {
      out.push(`[${current.join(",")}]`);
      current = [];
      size = 0;
    }
    current.push(encoded);
    size += encoded.length + 1;
  }
  if (current.length) out.push(`[${current.join(",")}]`);
  return out;
}
