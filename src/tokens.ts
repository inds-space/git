import type { AuthPrincipal, Env, Permission } from "./types.ts";

// Repository credentials the forge mints itself: deploy keys (long-lived,
// one repository), and workspace/agent tokens (short-lived, for agents).
// Identity stays in Auth; these are credentials of a repository, not of a person.

export const REPO_TOKEN_PREFIX = "inds_rt_";

export type RepoTokenKind = "deploy_key" | "workspace" | "agent";

export interface RepoTokenRow {
  id: string;
  kind: RepoTokenKind;
  repo_id: number;
  read_repo_id: number | null;
  permission: "read" | "write";
  branches: string | null;
  title: string;
  agent: string | null;
  workspace_id: string | null;
  created_by: string;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function randomSecret(length = 40): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = "";
  for (const byte of bytes) out += ALPHABET[byte % ALPHABET.length];
  return out;
}

export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function mintRepoToken(env: Env, options: {
  kind: RepoTokenKind;
  repoId: number;
  readRepoId?: number | null;
  permission: "read" | "write";
  branches?: string[] | null;
  title?: string;
  agent?: string | null;
  workspaceId?: string | null;
  createdBy: string;
  ttlSeconds?: number | null;
}): Promise<{ token: string; row: RepoTokenRow }> {
  const token = REPO_TOKEN_PREFIX + randomSecret();
  const id = crypto.randomUUID();
  const expiresAt = options.ttlSeconds ? new Date(Date.now() + options.ttlSeconds * 1000).toISOString() : null;
  const row = await env.DB.prepare(
    `INSERT INTO repo_tokens (id, token_hash, kind, repo_id, read_repo_id, permission, branches, title, agent, workspace_id, created_by, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
     RETURNING id, kind, repo_id, read_repo_id, permission, branches, title, agent, workspace_id, created_by, created_at, expires_at, last_used_at`
  ).bind(
    id, await hashToken(token), options.kind, options.repoId, options.readRepoId ?? null, options.permission,
    options.branches ? JSON.stringify(options.branches) : null, options.title ?? "", options.agent ?? null,
    options.workspaceId ?? null, options.createdBy, expiresAt,
  ).first<RepoTokenRow>();
  return { token, row: row! };
}

const SCOPES: Record<RepoTokenKind, string[]> = {
  deploy_key: ["code"],
  workspace: ["code", "issues", "pulls", "discussions", "wiki"],
  agent: ["code", "issues", "pulls", "discussions", "wiki"],
};

/** Resolve a forge-minted token to a principal, or null if unknown or expired. */
export async function principalFromRepoToken(env: Env, token: string, exec?: ExecutionContext): Promise<AuthPrincipal | null> {
  if (!token.startsWith(REPO_TOKEN_PREFIX) || token.length > 100) return null;
  const row = await env.DB.prepare(
    `SELECT id, kind, repo_id, read_repo_id, permission, branches, title, agent, workspace_id, created_by,
            created_at, expires_at, last_used_at
     FROM repo_tokens WHERE token_hash = ?1`
  ).bind(await hashToken(token)).first<RepoTokenRow>();
  if (!row) return null;
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) return null;

  // Coarse last-used tracking: at most one write per token per hour.
  const lastUsed = row.last_used_at ? new Date(row.last_used_at.replace(" ", "T") + "Z").getTime() : 0;
  if (exec && Date.now() - lastUsed > 3600_000) {
    exec.waitUntil(env.DB.prepare("UPDATE repo_tokens SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?1").bind(row.id).run());
  }

  const agentName = row.agent ?? null;
  const name = agentName ?? row.title ?? "deploy key";
  return {
    id: row.kind === "deploy_key" ? `deploy-key:${row.id}` : `agent:${agentName ?? row.id}`,
    name,
    email: "",
    username: agentName ?? undefined,
    authType: "repo_token",
    roles: [],
    permissions: [],
    organizations: [],
    agent: agentName,
    onBehalfOf: row.created_by,
    token: {
      kind: row.kind,
      id: row.id,
      permission: row.permission as Permission,
      repositories: null,
      repoIds: [row.repo_id],
      readRepoIds: row.read_repo_id ? [row.read_repo_id] : [],
      branches: row.branches ? (JSON.parse(row.branches) as string[]) : null,
      scopes: SCOPES[row.kind],
    },
  };
}

export function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/** Whether a principal's token may update this branch (pushes, web edits, merges). */
export function canPushBranch(principal: AuthPrincipal | null, branch: string): boolean {
  const patterns = principal?.token?.branches;
  if (!patterns) return true;
  return patterns.some((pattern) => globToRegExp(pattern).test(branch));
}
