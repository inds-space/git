import { displayName, hasPermission, requireArea, requirePermission } from "./auth.ts";
import { isValidBranchName, openRemote, resolveCommit } from "./artifacts.ts";
import { emptyPack } from "./commits.ts";
import { listRefs, pushRefs } from "./gitproto.ts";
import { emit } from "./hooks.ts";
import { fail, json, noContent, pageParams, positiveInt, readJson, text } from "./http.ts";
import { ZERO_SHA } from "./objects.ts";
import { forgeOrigin, repoPath } from "./repos.ts";
import type { Env, RepoContext, RepoRow } from "./types.ts";

// Releases: a tag plus notes and downloadable files. Assets live in R2 under
// releases/<repo id>/<release id>/<asset id>; source archives come from the
// archive endpoint at the tag.

const MAX_ASSET = 100 * 1024 * 1024;
const MAX_ASSETS = 50;
const ASSET_NAME = /^[A-Za-z0-9._+-][A-Za-z0-9._+ -]{0,199}$/;

interface ReleaseRow {
  id: number;
  repo_id: number;
  tag: string;
  name: string;
  body: string;
  draft: number;
  prerelease: number;
  target_sha: string | null;
  author_id: string;
  author_name: string;
  created_at: string;
  published_at: string | null;
}

interface AssetRow {
  id: number;
  release_id: number;
  name: string;
  size: number;
  content_type: string;
  r2_key: string;
  download_count: number;
  created_at: string;
}

function canSeeDrafts(ctx: RepoContext): boolean {
  return hasPermission(ctx.repo, ctx.permission, "write");
}

function assetUrl(env: Env, repo: RepoRow, release: ReleaseRow, asset: AssetRow): string {
  return `${forgeOrigin(env)}/api/repos/${repoPath(repo)}/releases/${release.id}/assets/${encodeURIComponent(asset.name)}`;
}

async function releaseJson(env: Env, repo: RepoRow, release: ReleaseRow) {
  const assets = await env.DB.prepare("SELECT * FROM release_assets WHERE release_id = ?1 ORDER BY name").bind(release.id).all<AssetRow>();
  const archive = (format: string) => `${forgeOrigin(env)}/api/repos/${repoPath(repo)}/archive?ref=${encodeURIComponent(release.tag)}&format=${format}`;
  return {
    id: release.id,
    tag: release.tag,
    name: release.name || release.tag,
    body: release.body,
    draft: !!release.draft,
    prerelease: !!release.prerelease,
    target_sha: release.target_sha,
    author: release.author_name,
    created_at: release.created_at,
    published_at: release.published_at,
    assets: assets.results.map((asset) => ({
      id: asset.id,
      name: asset.name,
      size: asset.size,
      content_type: asset.content_type,
      download_count: asset.download_count,
      created_at: asset.created_at,
      url: assetUrl(env, repo, release, asset),
    })),
    zipball_url: archive("zip"),
    tarball_url: archive("tar.gz"),
  };
}

async function findRelease(ctx: RepoContext, id: string): Promise<ReleaseRow> {
  const release = await ctx.env.DB.prepare("SELECT * FROM releases WHERE id = ?1 AND repo_id = ?2")
    .bind(positiveInt(id, "release"), ctx.repo.id).first<ReleaseRow>();
  if (!release || (release.draft && !canSeeDrafts(ctx))) throw fail(404, "Unknown release");
  return release;
}

export async function listReleases(ctx: RepoContext): Promise<Response> {
  const { page, perPage, offset } = pageParams(ctx.url, 20, 100);
  const rows = await ctx.env.DB.prepare(
    `SELECT * FROM releases WHERE repo_id = ?1 ${canSeeDrafts(ctx) ? "" : "AND draft = 0"}
     ORDER BY COALESCE(published_at, created_at) DESC, id DESC LIMIT ?2 OFFSET ?3`
  ).bind(ctx.repo.id, perPage + 1, offset).all<ReleaseRow>();
  const releases = await Promise.all(rows.results.slice(0, perPage).map((row) => releaseJson(ctx.env, ctx.repo, row)));
  return json({ page, releases, hasMore: rows.results.length > perPage });
}

export async function latestRelease(ctx: RepoContext): Promise<Response> {
  const row = await ctx.env.DB.prepare(
    "SELECT * FROM releases WHERE repo_id = ?1 AND draft = 0 AND prerelease = 0 ORDER BY published_at DESC, id DESC LIMIT 1"
  ).bind(ctx.repo.id).first<ReleaseRow>();
  if (!row) throw fail(404, "No published releases");
  return json({ release: await releaseJson(ctx.env, ctx.repo, row) });
}

export async function getRelease(ctx: RepoContext, id: string): Promise<Response> {
  return json({ release: await releaseJson(ctx.env, ctx.repo, await findRelease(ctx, id)) });
}

export async function getReleaseByTag(ctx: RepoContext, tag: string): Promise<Response> {
  const row = await ctx.env.DB.prepare("SELECT * FROM releases WHERE repo_id = ?1 AND tag = ?2").bind(ctx.repo.id, tag).first<ReleaseRow>();
  if (!row || (row.draft && !canSeeDrafts(ctx))) throw fail(404, "Unknown release");
  return json({ release: await releaseJson(ctx.env, ctx.repo, row) });
}

/** POST /releases {tag, target?, name?, body?, draft?, prerelease?} — creates the tag when it does not exist. */
export async function createRelease(ctx: RepoContext): Promise<Response> {
  const principal = requirePermission(ctx, "write");
  requireArea(ctx, "releases");
  const body = await readJson<{ tag: string; target: string; name: string; body: string; draft: boolean; prerelease: boolean }>(ctx.request);
  const tag = text(body.tag, "tag", 200, { required: true });
  if (!isValidBranchName(tag)) throw fail(400, "Invalid tag name");
  const existing = await ctx.env.DB.prepare("SELECT id FROM releases WHERE repo_id = ?1 AND tag = ?2").bind(ctx.repo.id, tag).first();
  if (existing) throw fail(409, `A release for ${tag} already exists`);

  const remote = await openRemote(ctx.env, ctx.repo, "write");
  const refs = await listRefs(remote);
  const tagRef = `refs/tags/${tag}`;
  let targetSha = refs.peeled.get(tagRef) ?? refs.refs.get(tagRef) ?? null;
  if (!targetSha) {
    using artifact = await ctx.env.ARTIFACTS.get(ctx.repo.artifact_name);
    targetSha = (await resolveCommit(artifact, text(body.target, "target", 250) || ctx.repo.default_branch)).hash;
    const pushed = await pushRefs(remote, [{ ref: tagRef, old: ZERO_SHA, new: targetSha }], await emptyPack());
    if (!pushed.ok) throw fail(409, `Tag ${tag} could not be created`, { reason: pushed.unpackError ?? pushed.refs.get(tagRef) });
    emit(ctx.env, ctx.exec, ctx.repo, "push", null, { ref: tagRef, before: ZERO_SHA, after: targetSha, created: true, deleted: false, pusher: displayName(principal) }, principal);
  }

  const draft = body.draft ? 1 : 0;
  const release = await ctx.env.DB.prepare(
    `INSERT INTO releases (repo_id, tag, name, body, draft, prerelease, target_sha, author_id, author_name, published_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, CASE WHEN ?5 = 0 THEN CURRENT_TIMESTAMP END) RETURNING *`
  ).bind(
    ctx.repo.id, tag, text(body.name, "name", 256), text(body.body, "body", 125000), draft, body.prerelease ? 1 : 0,
    targetSha, principal.id, displayName(principal),
  ).first<ReleaseRow>();
  const payload = await releaseJson(ctx.env, ctx.repo, release!);
  if (!draft) emit(ctx.env, ctx.exec, ctx.repo, "release", "published", { release: payload }, principal);
  return json({ release: payload }, { status: 201 });
}

export async function updateRelease(ctx: RepoContext, id: string): Promise<Response> {
  const principal = requirePermission(ctx, "write");
  requireArea(ctx, "releases");
  const release = await findRelease(ctx, id);
  const body = await readJson<{ name: string; body: string; draft: boolean; prerelease: boolean }>(ctx.request);
  const draft = body.draft === undefined ? release.draft : body.draft ? 1 : 0;
  const updated = await ctx.env.DB.prepare(
    `UPDATE releases SET name = ?2, body = ?3, draft = ?4, prerelease = ?5,
       published_at = CASE WHEN ?4 = 0 THEN COALESCE(published_at, CURRENT_TIMESTAMP) ELSE NULL END
     WHERE id = ?1 RETURNING *`
  ).bind(
    release.id,
    body.name === undefined ? release.name : text(body.name, "name", 256),
    body.body === undefined ? release.body : text(body.body, "body", 125000),
    draft,
    body.prerelease === undefined ? release.prerelease : body.prerelease ? 1 : 0,
  ).first<ReleaseRow>();
  const payload = await releaseJson(ctx.env, ctx.repo, updated!);
  emit(ctx.env, ctx.exec, ctx.repo, "release", release.draft && !draft ? "published" : "edited", { release: payload }, principal);
  return json({ release: payload });
}

export async function deleteRelease(ctx: RepoContext, id: string): Promise<Response> {
  const principal = requirePermission(ctx, "write");
  requireArea(ctx, "releases");
  const release = await findRelease(ctx, id);
  const assets = await ctx.env.DB.prepare("SELECT r2_key FROM release_assets WHERE release_id = ?1").bind(release.id).all<{ r2_key: string }>();
  if (assets.results.length) await ctx.env.STORAGE.delete(assets.results.map((asset) => asset.r2_key));
  await ctx.env.DB.prepare("DELETE FROM releases WHERE id = ?1").bind(release.id).run();
  emit(ctx.env, ctx.exec, ctx.repo, "release", "deleted", { release: { id: release.id, tag: release.tag } }, principal);
  return noContent();
}

/** PUT /releases/:id/assets/:name with the file as the request body. */
export async function uploadAsset(ctx: RepoContext, id: string, name: string): Promise<Response> {
  requirePermission(ctx, "write");
  requireArea(ctx, "releases");
  const release = await findRelease(ctx, id);
  if (!ASSET_NAME.test(name)) throw fail(400, "Asset names use letters, digits, spaces and . _ + - (max 200)");
  const size = Number(ctx.request.headers.get("content-length"));
  if (!Number.isSafeInteger(size) || size <= 0) throw fail(411, "Send the file with a Content-Length");
  if (size > MAX_ASSET) throw fail(413, "Release assets are limited to 100 MiB");
  if (!ctx.request.body) throw fail(400, "Request body is empty");
  const count = await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM release_assets WHERE release_id = ?1 AND name != ?2")
    .bind(release.id, name).first<{ n: number }>();
  if ((count?.n ?? 0) >= MAX_ASSETS) throw fail(409, `A release can hold at most ${MAX_ASSETS} assets`);

  const contentType = (ctx.request.headers.get("content-type") || "application/octet-stream").slice(0, 200);
  const key = `releases/${ctx.repo.id}/${release.id}/${crypto.randomUUID()}`;
  const body = ctx.request.body.pipeThrough(new FixedLengthStream(size));
  await ctx.env.STORAGE.put(key, body, { httpMetadata: { contentType } });
  const previous = await ctx.env.DB.prepare("SELECT r2_key FROM release_assets WHERE release_id = ?1 AND name = ?2").bind(release.id, name).first<{ r2_key: string }>();
  const asset = await ctx.env.DB.prepare(
    `INSERT INTO release_assets (release_id, name, size, content_type, r2_key) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT (release_id, name) DO UPDATE SET size = excluded.size, content_type = excluded.content_type,
       r2_key = excluded.r2_key, download_count = 0, created_at = CURRENT_TIMESTAMP
     RETURNING *`
  ).bind(release.id, name, size, contentType, key).first<AssetRow>();
  if (previous) await ctx.env.STORAGE.delete(previous.r2_key);
  return json({ asset: { ...asset, url: assetUrl(ctx.env, ctx.repo, release, asset!) } }, { status: 201 });
}

export async function downloadAsset(ctx: RepoContext, id: string, name: string): Promise<Response> {
  const release = await findRelease(ctx, id);
  const asset = await ctx.env.DB.prepare("SELECT * FROM release_assets WHERE release_id = ?1 AND name = ?2").bind(release.id, name).first<AssetRow>();
  if (!asset) throw fail(404, "Unknown asset");
  const object = await ctx.env.STORAGE.get(asset.r2_key);
  if (!object) throw fail(404, "Asset data is missing");
  ctx.exec.waitUntil(ctx.env.DB.prepare("UPDATE release_assets SET download_count = download_count + 1 WHERE id = ?1").bind(asset.id).run());
  return new Response(object.body, {
    headers: {
      // Never render uploaded files on the forge origin.
      "content-type": "application/octet-stream",
      "content-length": String(object.size),
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(asset.name)}`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, max-age=300",
    },
  });
}

export async function deleteAsset(ctx: RepoContext, id: string, name: string): Promise<Response> {
  requirePermission(ctx, "write");
  requireArea(ctx, "releases");
  const release = await findRelease(ctx, id);
  const asset = await ctx.env.DB.prepare("DELETE FROM release_assets WHERE release_id = ?1 AND name = ?2 RETURNING r2_key")
    .bind(release.id, name).first<{ r2_key: string }>();
  if (!asset) throw fail(404, "Unknown asset");
  await ctx.env.STORAGE.delete(asset.r2_key);
  return noContent();
}
