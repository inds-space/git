import { authenticate, hasPermission, repoPermission } from "./auth.ts";
import { signToken, verifyToken } from "./crypto.ts";
import { findRepo, forgeOrigin } from "./repos.ts";
import type { Env, RepoRow } from "./types.ts";

// Git LFS server (batch API, basic transfer). Objects are stored once in R2
// under lfs/<sha256 oid>; each repository records which objects it may read.
// Transfers go through the Worker with a signed, short-lived URL-scoped token,
// so git-lfs does not re-authenticate against Auth for every object.

const LFS_TYPE = "application/vnd.git-lfs+json";
const OID = /^[0-9a-f]{64}$/;
const TRANSFER_TTL = 3600;
/** Workers accept request bodies up to 100 MB. */
const MAX_OBJECT = 100 * 1024 * 1024;

const lfsPath = /^\/([^/]+)\/([^/]+)\.git\/info\/lfs\/(objects\/batch|objects\/([0-9a-f]{64})(\/verify)?|locks.*)$/;

export function isLfsRequest(pathname: string): boolean {
  return lfsPath.test(pathname);
}

function lfsJson(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": LFS_TYPE, "cache-control": "no-store", ...headers } });
}

function lfsError(status: number, message: string): Response {
  const headers: Record<string, string> = status === 401 ? { "LFS-Authenticate": 'Basic realm="git.inds.space"' } : {};
  return lfsJson({ message }, status, headers);
}

function objectKey(oid: string): string {
  return `lfs/${oid}`;
}

interface TransferClaims {
  repo: number;
  op: "download" | "upload";
  oid: string;
  size: number;
}

export async function handleLfs(request: Request, env: Env, exec: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const match = url.pathname.match(lfsPath)!;
  const [, owner, name, action, oid, verify] = match;
  const repo = await findRepo(env, owner, name);

  if (action.startsWith("locks")) return lfsError(404, "File locking is not supported");

  if (action === "objects/batch") {
    if (request.method !== "POST") return lfsError(405, "Method not allowed");
    return batch(request, env, exec, repo, owner, name);
  }

  // Object transfer: authorized by the signed token from the batch response.
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const claims = await verifyToken<TransferClaims>(env, "lfs-transfer", token);
  if (!repo || !claims || claims.repo !== repo.id || claims.oid !== oid) return lfsError(401, "Invalid or expired transfer token");

  if (verify) {
    if (claims.op !== "upload") return lfsError(403, "Not an upload");
    const object = await env.STORAGE.head(objectKey(oid));
    if (!object || object.size !== claims.size) return lfsError(422, "Object was not uploaded");
    await recordObject(env, repo.id, oid, object.size);
    return lfsJson({});
  }

  if (request.method === "GET") {
    if (claims.op !== "download") return lfsError(403, "Not a download");
    const object = await env.STORAGE.get(objectKey(oid));
    if (!object) return lfsError(404, "Object not found");
    return new Response(object.body, {
      headers: { "content-type": "application/octet-stream", "content-length": String(object.size), "cache-control": "private, max-age=3600" },
    });
  }

  if (request.method === "PUT") {
    if (claims.op !== "upload") return lfsError(403, "Not an upload");
    const length = Number(request.headers.get("content-length"));
    if (!request.body || length !== claims.size) return lfsError(400, "Content-Length must match the object size");
    // R2 checks the SHA-256 against the oid, so a corrupt or forged upload is rejected.
    await env.STORAGE.put(objectKey(oid), request.body.pipeThrough(new FixedLengthStream(length)), {
      sha256: oid,
      httpMetadata: { contentType: "application/octet-stream" },
    });
    await recordObject(env, repo.id, oid, length);
    return new Response(null, { status: 200 });
  }
  return lfsError(405, "Method not allowed");
}

async function recordObject(env: Env, repoId: number, oid: string, size: number): Promise<void> {
  await env.DB.prepare("INSERT OR IGNORE INTO lfs_objects (repo_id, oid, size) VALUES (?1, ?2, ?3)").bind(repoId, oid, size).run();
}

async function batch(request: Request, env: Env, exec: ExecutionContext, repo: RepoRow | null, owner: string, name: string): Promise<Response> {
  const principal = await authenticate(request, env, exec);
  const body = await request.json().catch(() => null) as {
    operation?: string;
    transfers?: string[];
    objects?: Array<{ oid?: string; size?: number }>;
  } | null;
  if (!body || (body.operation !== "download" && body.operation !== "upload") || !Array.isArray(body.objects)) {
    return lfsError(422, "Invalid batch request");
  }
  if (!repo) return principal ? lfsError(404, "Repository not found") : lfsError(401, "Authentication required");
  const permission = await repoPermission(env, repo, principal);
  const required = body.operation === "upload" ? "write" : "read";
  if (!hasPermission(repo, permission, "read")) return principal ? lfsError(404, "Repository not found") : lfsError(401, "Authentication required");
  if (!hasPermission(repo, permission, required)) return principal ? lfsError(403, "Write access is required") : lfsError(401, "Authentication required");
  if (required === "write" && repo.archived) return lfsError(403, "This repository is archived");
  if (body.transfers && !body.transfers.includes("basic")) return lfsError(422, "Only the basic transfer adapter is supported");
  if (body.objects.length > 1000) return lfsError(413, "At most 1000 objects per batch");

  const base = `${forgeOrigin(env)}/${owner}/${name}.git/info/lfs/objects`;
  const objects = [];
  for (const item of body.objects) {
    const oid = String(item.oid ?? "");
    const size = Number(item.size);
    if (!OID.test(oid) || !Number.isSafeInteger(size) || size < 0) {
      objects.push({ oid, size, error: { code: 422, message: "Invalid object" } });
      continue;
    }
    const known = await env.DB.prepare("SELECT size FROM lfs_objects WHERE repo_id = ?1 AND oid = ?2").bind(repo.id, oid).first<{ size: number }>();

    if (body.operation === "download") {
      if (!known) {
        objects.push({ oid, size, error: { code: 404, message: "Object does not exist" } });
        continue;
      }
      const token = await signToken(env, "lfs-transfer", { repo: repo.id, op: "download", oid, size: known.size }, TRANSFER_TTL);
      objects.push({
        oid, size: known.size, authenticated: true,
        actions: { download: { href: `${base}/${oid}`, header: { Authorization: `Bearer ${token}` }, expires_in: TRANSFER_TTL } },
      });
      continue;
    }

    if (size > MAX_OBJECT) {
      objects.push({ oid, size, error: { code: 422, message: "Objects larger than 100 MB are not supported" } });
      continue;
    }
    if (known) {
      objects.push({ oid, size, authenticated: true });
      continue;
    }
    // Content already stored for another repository needs no upload.
    const stored = await env.STORAGE.head(objectKey(oid));
    if (stored && stored.size === size) {
      await recordObject(env, repo.id, oid, size);
      objects.push({ oid, size, authenticated: true });
      continue;
    }
    const token = await signToken(env, "lfs-transfer", { repo: repo.id, op: "upload", oid, size }, TRANSFER_TTL);
    const header = { Authorization: `Bearer ${token}` };
    objects.push({
      oid, size, authenticated: true,
      actions: {
        upload: { href: `${base}/${oid}`, header, expires_in: TRANSFER_TTL },
        verify: { href: `${base}/${oid}/verify`, header, expires_in: TRANSFER_TTL },
      },
    });
  }
  return lfsJson({ transfer: "basic", objects, hash_algo: "sha256" });
}
