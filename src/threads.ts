import { dispatchIssue, dispatchMentions } from "./agents.ts";
import { displayName, hasPermission, requireArea, requireParticipant, requirePermission } from "./auth.ts";
import { emit } from "./hooks.ts";
import { fail, json, noContent, pageParams, positiveInt, readJson, text } from "./http.ts";
import type { AuthPrincipal, RepoContext } from "./types.ts";

// Issues, discussions and pull requests are all numbered threads with a
// title, body, open/closed state and a flat list of comments.

export type ThreadKind = "issue" | "discussion" | "pull";

const AREA = { issue: "issues", discussion: "discussions", pull: "pulls" } as const;
const EVENT = { issue: "issue", discussion: "discussion", pull: "pull_request" } as const;

const TABLES = {
  issue: { table: "issues", comments: "issue_comments", fk: "issue_id" },
  discussion: { table: "discussions", comments: "discussion_comments", fk: "discussion_id" },
  pull: { table: "pull_requests", comments: "pull_request_comments", fk: "pull_request_id" },
} as const;

export const DISCUSSION_CATEGORIES = ["general", "ideas", "q-a", "show-and-tell", "announcements"] as const;

export const TITLE_MAX = 256;
export const BODY_MAX = 65536;

export interface ThreadRow {
  id: number;
  repo_id: number;
  number: number;
  author_id: string;
  author_name: string;
  title: string;
  body: string;
  state: string;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
  [column: string]: unknown;
}

export interface CommentRow {
  id: number;
  author_id: string;
  author_name: string;
  body: string;
  created_at: string;
  updated_at: string;
}

/**
 * Insert a thread with the repository's next number. Issues, pull requests and
 * discussions share one number sequence, as on GitHub. The MAX() and INSERT run
 * as one statement, and UNIQUE(repo_id, number) backs it up.
 */
export async function insertNumbered<T>(
  ctx: RepoContext,
  kind: ThreadKind,
  columns: Record<string, string | number | null>
): Promise<T> {
  const { table } = TABLES[kind];
  const names = Object.keys(columns);
  const values = Object.values(columns);
  const placeholders = names.map((_, index) => `?${index + 2}`).join(", ");
  const sql = `INSERT INTO ${table} (repo_id, number, ${names.join(", ")})
    SELECT ?1, COALESCE(MAX(n), 0) + 1, ${placeholders} FROM (
      SELECT number AS n FROM issues WHERE repo_id = ?1
      UNION ALL SELECT number FROM pull_requests WHERE repo_id = ?1
      UNION ALL SELECT number FROM discussions WHERE repo_id = ?1
    ) RETURNING *`;

  for (let attempt = 0; ; attempt += 1) {
    try {
      const row = await ctx.env.DB.prepare(sql).bind(ctx.repo.id, ...values).first<T>();
      if (!row) throw new Error("insert returned no row");
      return row;
    } catch (error) {
      if (attempt < 2 && String(error).includes("UNIQUE")) continue;
      throw error;
    }
  }
}

export async function findThread(ctx: RepoContext, kind: ThreadKind, number: string): Promise<ThreadRow> {
  const { table } = TABLES[kind];
  const row = await ctx.env.DB.prepare(`SELECT * FROM ${table} WHERE repo_id = ?1 AND number = ?2`)
    .bind(ctx.repo.id, positiveInt(number)).first<ThreadRow>();
  if (!row) throw fail(404, `Unknown ${kind === "pull" ? "pull request" : kind}`);
  return row;
}

export async function listThreads(ctx: RepoContext, kind: ThreadKind, states: string[]): Promise<Response> {
  const { table, comments, fk } = TABLES[kind];
  const { page, perPage, offset } = pageParams(ctx.url);
  const requested = ctx.url.searchParams.get("state") || "open";
  const filter = requested === "all" ? states : [requested];
  if (!filter.every((state) => states.includes(state))) throw fail(400, `state must be one of ${[...states, "all"].join(", ")}`);
  const query = (ctx.url.searchParams.get("q") || "").trim().slice(0, 100);
  const category = kind === "discussion" ? ctx.url.searchParams.get("category") : null;

  const where = [`t.repo_id = ?1`, `t.state IN (${filter.map((_, i) => `?${i + 2}`).join(", ")})`];
  const params: Array<string | number> = [ctx.repo.id, ...filter];
  if (query) {
    params.push(`%${query.replace(/[\\%_]/g, (c) => "\\" + c)}%`);
    where.push(`t.title LIKE ?${params.length} ESCAPE '\\'`);
  }
  if (category) {
    params.push(category);
    where.push(`t.category = ?${params.length}`);
  }
  params.push(perPage + 1, offset);

  const rows = await ctx.env.DB.prepare(
    `SELECT t.*, (SELECT COUNT(*) FROM ${comments} c WHERE c.${fk} = t.id) AS comment_count
     FROM ${table} t WHERE ${where.join(" AND ")}
     ORDER BY t.number DESC LIMIT ?${params.length - 1} OFFSET ?${params.length}`
  ).bind(...params).all<ThreadRow>();

  const counts = await ctx.env.DB.prepare(
    `SELECT state, COUNT(*) AS count FROM ${table} WHERE repo_id = ?1 GROUP BY state`
  ).bind(ctx.repo.id).all<{ state: string; count: number }>();

  return json({
    items: rows.results.slice(0, perPage),
    page,
    hasMore: rows.results.length > perPage,
    counts: Object.fromEntries(counts.results.map((row) => [row.state, row.count])),
  });
}

export async function threadComments(ctx: RepoContext, kind: ThreadKind, thread: ThreadRow): Promise<CommentRow[]> {
  const { comments, fk } = TABLES[kind];
  const rows = await ctx.env.DB.prepare(
    `SELECT id, author_id, author_name, body, created_at, updated_at FROM ${comments}
     WHERE ${fk} = ?1 ORDER BY id LIMIT 1000`
  ).bind(thread.id).all<CommentRow>();
  return rows.results;
}

export function canModerate(ctx: RepoContext): boolean {
  return hasPermission(ctx.repo, ctx.permission, "write") && !!ctx.principal;
}

function isAuthor(principal: AuthPrincipal, row: { author_id: string }): boolean {
  return row.author_id === principal.id;
}

export async function getThread(ctx: RepoContext, kind: ThreadKind, number: string): Promise<Response> {
  const thread = await findThread(ctx, kind, number);
  return json({ item: thread, comments: await threadComments(ctx, kind, thread), viewer: viewer(ctx, thread) });
}

export function viewer(ctx: RepoContext, thread: { author_id: string }) {
  const principal = ctx.principal;
  return {
    signedIn: !!principal,
    canComment: !!principal,
    canEdit: !!principal && (isAuthor(principal, thread) || canModerate(ctx)),
    canModerate: canModerate(ctx),
    id: principal?.id ?? null,
  };
}

export async function createThread(ctx: RepoContext, kind: "issue" | "discussion"): Promise<Response> {
  const principal = requireParticipant(ctx);
  requireArea(ctx, AREA[kind]);
  const body = await readJson<{ title: string; body: string; category: string }>(ctx.request);
  const columns: Record<string, string> = {
    author_id: principal.id,
    author_name: displayName(principal),
    title: text(body.title, "title", TITLE_MAX, { required: true }),
    body: text(body.body, "body", BODY_MAX),
  };
  if (kind === "discussion") {
    const category = body.category || "general";
    if (!DISCUSSION_CATEGORIES.includes(category as (typeof DISCUSSION_CATEGORIES)[number])) {
      throw fail(400, `category must be one of ${DISCUSSION_CATEGORIES.join(", ")}`);
    }
    if (category === "announcements") requirePermission(ctx, "write");
    columns.category = category;
  }
  const item = await insertNumbered<ThreadRow>(ctx, kind, columns);
  emit(ctx.env, ctx.exec, ctx.repo, EVENT[kind], "opened", { [EVENT[kind]]: item }, principal);
  if (kind === "issue") {
    ctx.exec.waitUntil(dispatchMentions(ctx.env, ctx.repo, principal, `${item.title}\n${item.body}`, { issue: item }).catch((error) => console.error("mention dispatch failed", error)));
  }
  return json({ item }, { status: 201 });
}

/** Edit title/body or open/close. Authors may edit their own threads; writers may edit any. */
export async function updateThread(ctx: RepoContext, kind: "issue" | "discussion", number: string): Promise<Response> {
  const principal = requireParticipant(ctx);
  requireArea(ctx, AREA[kind]);
  const thread = await findThread(ctx, kind, number);
  const body = await readJson<{ title: string; body: string; state: string; category: string; assignedAgent: string | null }>(ctx.request);

  // Assigning an agent hands it the issue: it gets a workspace and a task.
  if (kind === "issue" && body.assignedAgent !== undefined) {
    requirePermission(ctx, "write");
    if (principal.authType === "repo_token") throw fail(403, "Agents cannot assign agents");
    const agent = body.assignedAgent ? String(body.assignedAgent).toLowerCase() : null;
    const previous = (thread.assigned_agent as string | null) ?? null;
    await ctx.env.DB.prepare("UPDATE issues SET assigned_agent = ?1, updated_at = CURRENT_TIMESTAMP WHERE id = ?2").bind(agent, thread.id).run();
    thread.assigned_agent = agent;
    let dispatched = null;
    if (agent && agent !== previous) {
      dispatched = await dispatchIssue(ctx.env, ctx.repo, thread, agent, "assigned", principal);
      if (!dispatched) {
        await ctx.env.DB.prepare("UPDATE issues SET assigned_agent = ?1 WHERE id = ?2").bind(previous, thread.id).run();
        throw fail(404, `No agent named ${agent} accepts assignments here`);
      }
    }
    if (Object.keys(body).length === 1) {
      emit(ctx.env, ctx.exec, ctx.repo, "issue", agent ? "assigned" : "unassigned", { issue: thread, agent }, principal);
      return json({ item: thread, dispatched });
    }
  }

  if (!isAuthor(principal, thread) && !canModerate(ctx)) throw fail(403, "Only the author or repository writers can edit this");

  const title = body.title === undefined ? thread.title : text(body.title, "title", TITLE_MAX, { required: true });
  const content = body.body === undefined ? thread.body : text(body.body, "body", BODY_MAX);
  const state = body.state ?? thread.state;
  if (state !== "open" && state !== "closed") throw fail(400, "state must be open or closed");
  let category = (thread.category as string | undefined) ?? null;
  if (kind === "discussion" && body.category !== undefined) {
    if (!DISCUSSION_CATEGORIES.includes(body.category as (typeof DISCUSSION_CATEGORIES)[number])) {
      throw fail(400, `category must be one of ${DISCUSSION_CATEGORIES.join(", ")}`);
    }
    if (body.category === "announcements") requirePermission(ctx, "write");
    category = body.category;
  }

  const { table } = TABLES[kind];
  const item = await ctx.env.DB.prepare(
    `UPDATE ${table} SET title = ?1, body = ?2, state = ?3,
       closed_at = CASE WHEN ?3 = 'closed' THEN COALESCE(closed_at, CURRENT_TIMESTAMP) ELSE NULL END,
       ${kind === "discussion" ? "category = ?5," : ""}
       updated_at = CURRENT_TIMESTAMP
     WHERE id = ?4 RETURNING *`
  ).bind(title, content, state, thread.id, ...(kind === "discussion" ? [category] : [])).first<ThreadRow>();
  const action = state !== thread.state ? (state === "closed" ? "closed" : "reopened") : "edited";
  emit(ctx.env, ctx.exec, ctx.repo, EVENT[kind], action, { [EVENT[kind]]: item }, principal);
  return json({ item });
}

export async function addComment(ctx: RepoContext, kind: ThreadKind, number: string): Promise<Response> {
  const principal = requireParticipant(ctx);
  requireArea(ctx, AREA[kind]);
  const thread = await findThread(ctx, kind, number);
  const body = await readJson<{ body: string }>(ctx.request);
  const content = text(body.body, "body", BODY_MAX, { required: true });
  const { table, comments, fk } = TABLES[kind];

  const [comment] = await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      `INSERT INTO ${comments} (${fk}, author_id, author_name, body) VALUES (?1, ?2, ?3, ?4)
       RETURNING id, author_id, author_name, body, created_at, updated_at`
    ).bind(thread.id, principal.id, displayName(principal), content),
    ctx.env.DB.prepare(`UPDATE ${table} SET updated_at = CURRENT_TIMESTAMP WHERE id = ?1`).bind(thread.id),
  ]);
  const created = (comment.results as CommentRow[])[0];
  emit(ctx.env, ctx.exec, ctx.repo, `${EVENT[kind]}_comment`, "created", { comment: created, [EVENT[kind]]: thread }, principal);
  if (kind === "issue") {
    ctx.exec.waitUntil(dispatchMentions(ctx.env, ctx.repo, principal, content, { issue: thread }).catch((error) => console.error("mention dispatch failed", error)));
  }
  return json({ comment: created }, { status: 201 });
}

async function findComment(ctx: RepoContext, kind: ThreadKind, number: string, commentId: string) {
  const thread = await findThread(ctx, kind, number);
  const { comments, fk } = TABLES[kind];
  const comment = await ctx.env.DB.prepare(`SELECT * FROM ${comments} WHERE id = ?1 AND ${fk} = ?2`)
    .bind(positiveInt(commentId, "comment"), thread.id).first<CommentRow>();
  if (!comment) throw fail(404, "Unknown comment");
  return comment;
}

export async function updateComment(ctx: RepoContext, kind: ThreadKind, number: string, commentId: string): Promise<Response> {
  const principal = requireParticipant(ctx);
  const comment = await findComment(ctx, kind, number, commentId);
  if (!isAuthor(principal, comment)) throw fail(403, "Only the author can edit a comment");
  const body = await readJson<{ body: string }>(ctx.request);
  const content = text(body.body, "body", BODY_MAX, { required: true });
  const updated = await ctx.env.DB.prepare(
    `UPDATE ${TABLES[kind].comments} SET body = ?1, updated_at = CURRENT_TIMESTAMP WHERE id = ?2
     RETURNING id, author_id, author_name, body, created_at, updated_at`
  ).bind(content, comment.id).first<CommentRow>();
  return json({ comment: updated });
}

export async function deleteComment(ctx: RepoContext, kind: ThreadKind, number: string, commentId: string): Promise<Response> {
  const principal = requireParticipant(ctx);
  const comment = await findComment(ctx, kind, number, commentId);
  if (!isAuthor(principal, comment) && !canModerate(ctx)) throw fail(403, "Only the author or repository writers can delete a comment");
  await ctx.env.DB.prepare(`DELETE FROM ${TABLES[kind].comments} WHERE id = ?1`).bind(comment.id).run();
  return noContent();
}
