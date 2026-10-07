import { displayName, requirePermission } from "./auth.ts";
import { fail, json, noContent, readJson, text } from "./http.ts";
import type { RepoContext } from "./types.ts";

const SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;
const CONTENT_MAX = 256 * 1024;

export function slugify(title: string): string {
  return title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 100);
}

function checkSlug(slug: string): string {
  if (!SLUG.test(slug)) throw fail(404, "Unknown wiki page");
  return slug;
}

export async function listWikiPages(ctx: RepoContext): Promise<Response> {
  const rows = await ctx.env.DB.prepare(
    `SELECT slug, title, author_name, updated_at FROM wiki_pages WHERE repo_id = ?1
     ORDER BY CASE slug WHEN 'home' THEN 0 ELSE 1 END, title COLLATE NOCASE LIMIT 1000`
  ).bind(ctx.repo.id).all();
  return json({ pages: rows.results });
}

export async function getWikiPage(ctx: RepoContext, slug: string): Promise<Response> {
  const page = await ctx.env.DB.prepare("SELECT * FROM wiki_pages WHERE repo_id = ?1 AND slug = ?2")
    .bind(ctx.repo.id, checkSlug(slug)).first();
  if (!page) throw fail(404, "Unknown wiki page");
  return json({ page });
}

/** Create or replace a page. The slug in the URL is the page's identity; titles can change freely. */
export async function putWikiPage(ctx: RepoContext, slug: string): Promise<Response> {
  const principal = requirePermission(ctx, "write");
  const body = await readJson<{ title: string; content: string }>(ctx.request, CONTENT_MAX + 4096);
  const title = text(body.title, "title", 200, { required: true });
  const content = text(body.content, "content", CONTENT_MAX);
  const page = await ctx.env.DB.prepare(
    `INSERT INTO wiki_pages (repo_id, slug, title, content, author_id, author_name)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(repo_id, slug) DO UPDATE SET
       title = excluded.title,
       content = excluded.content,
       author_id = excluded.author_id,
       author_name = excluded.author_name,
       updated_at = CURRENT_TIMESTAMP
     RETURNING *`
  ).bind(ctx.repo.id, checkSlug(slug), title, content, principal.id, displayName(principal)).first();
  return json({ page });
}

export async function deleteWikiPage(ctx: RepoContext, slug: string): Promise<Response> {
  requirePermission(ctx, "write");
  const result = await ctx.env.DB.prepare("DELETE FROM wiki_pages WHERE repo_id = ?1 AND slug = ?2")
    .bind(ctx.repo.id, checkSlug(slug)).run();
  if (!result.meta.changes) throw fail(404, "Unknown wiki page");
  return noContent();
}
