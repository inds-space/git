import { fail } from "./http.ts";
import { listRefs, type GitRemote, type RefAdvertisement } from "./gitproto.ts";
import type { Env, RepoRow } from "./types.ts";

export const SHA_PATTERN = /^[0-9a-f]{40}$/;

/** Short-lived Smart HTTP credentials for the repository's Artifacts remote. */
export async function openRemote(env: Env, repo: RepoRow, scope: "read" | "write", ttlSeconds = 300): Promise<GitRemote> {
  using artifact = await env.ARTIFACTS.get(repo.artifact_name);
  const [info, token] = await Promise.all([artifact.info(), artifact.createToken(scope, ttlSeconds)]);
  return { url: info.remote.replace(/\/$/, ""), token: token.plaintext };
}

export async function readRefs(env: Env, repo: RepoRow): Promise<RefAdvertisement> {
  return listRefs(await openRemote(env, repo, "read"));
}

export function branchRef(name: string): string {
  return `refs/heads/${name}`;
}

export function shortRefName(ref: string): string {
  return ref.replace(/^refs\/(heads|tags)\//, "");
}

/** Git's check-ref-format rules, reduced to what branch names here may contain. */
export function isValidBranchName(name: string): boolean {
  if (!name || name.length > 200) return false;
  if (name.startsWith("/") || name.endsWith("/") || name.endsWith(".") || name.endsWith(".lock")) return false;
  if (name.includes("..") || name.includes("//") || name.includes("@{") || name === "@") return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  return name.split("/").every((part) => part && !part.startsWith("."));
}

/**
 * Resolve a branch, tag, or full commit id to a commit. Artifacts' `log`
 * resolves any ref, so one call yields the commit and its tree.
 */
export async function resolveCommit(artifact: ArtifactsRepo, ref: string): Promise<ArtifactsCommitMetadata> {
  if (!ref || ref.length > 250) throw fail(404, "Unknown ref");
  const commit = SHA_PATTERN.test(ref)
    ? await artifact.readCommit(ref).catch(() => null)
    : (await artifact.log({ ref, limit: 1 }))[0];
  if (!commit) throw fail(404, `Unknown ref: ${ref}`);
  return commit;
}

export type PathTarget =
  | { type: "tree"; hash: string; mode: string }
  | { type: "blob" | "exec" | "symlink" | "gitlink"; hash: string; mode: string };

export function normalizePath(path: string): string {
  const parts = path.split("/").filter(Boolean);
  if (parts.some((part) => part === "." || part === "..")) throw fail(400, "Invalid path");
  return parts.join("/");
}

export async function resolvePath(artifact: ArtifactsRepo, rootTree: string, path: string): Promise<PathTarget | null> {
  const parts = normalizePath(path).split("/").filter(Boolean);
  let current: PathTarget = { type: "tree", hash: rootTree, mode: "40000" };
  for (const part of parts) {
    if (current.type !== "tree") return null;
    const entries = await artifact.readTree(current.hash);
    const entry = entries?.find((candidate) => candidate.name === part);
    if (!entry) return null;
    current = { type: entry.type, hash: entry.hash, mode: entry.mode };
  }
  return current;
}

export function isArtifactsError(error: unknown, code: string): boolean {
  return !!error && typeof error === "object" && (error as { code?: string }).code === code;
}
