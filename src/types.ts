import type { IndexWorkflowParams } from "./search/indexer.ts";

export type Permission = "read" | "write" | "admin";

/** Forge API areas a token can be limited to. */
export type Area = "code" | "issues" | "pulls" | "discussions" | "wiki" | "releases" | "admin";
export const ALL_AREAS: Area[] = ["code", "issues", "pulls", "discussions", "wiki", "releases", "admin"];

export interface OrganizationMembership {
  id: string;
  name: string;
  slug: string;
  role: string;
}

/**
 * What a non-session credential may do. Auth-issued tokens (PATs, MCP OAuth)
 * narrow the user's own access; forge-minted repo tokens (deploy keys,
 * workspace and agent tokens) grant access to specific repositories directly.
 */
export interface TokenGrant {
  kind: "pat" | "oauth" | "deploy_key" | "workspace" | "agent";
  id: string | null;
  permission: Permission;
  /** Auth tokens: lowercased "owner/name" list, or null for every repository. */
  repositories: string[] | null;
  /** Forge tokens: repositories with `permission`, plus read-only ones. */
  repoIds?: number[];
  readRepoIds?: number[];
  /** Forge tokens: branch globs the token may push to; null means any. */
  branches?: string[] | null;
  scopes: string[];
  clientId?: string | null;
}

export interface AuthPrincipal {
  id: string;
  name: string;
  email: string;
  username?: string;
  image?: string | null;
  authType: "session" | "api_key" | "oauth" | "repo_token";
  roles: string[];
  permissions: string[];
  organizations: OrganizationMembership[];
  token: TokenGrant | null;
  /** Set when an agent acts through a forge-minted agent or workspace token. */
  agent?: string | null;
  /** User who created a forge-minted token. */
  onBehalfOf?: string | null;
}

export interface RepoRow {
  id: number;
  owner_type: "user" | "org";
  owner_id: string;
  owner_slug: string;
  name: string;
  artifact_name: string;
  description: string;
  visibility: "public" | "private";
  default_branch: string;
  kind: "repo" | "workspace";
  parent_id: number | null;
  archived: number;
  source_url: string | null;
  /** Set on mirrors: the repository they mirror (issues, pull requests and Git come from there). */
  mirror_of: string | null;
  star_count: number;
  fork_count: number;
  pushed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Env {
  ARTIFACTS: Artifacts;
  DB: D1Database;
  /** LFS objects and release assets. */
  STORAGE: R2Bucket;
  ASSETS: Fetcher;
  AI: Ai;
  VECTORIZE: VectorizeIndex;
  INDEXER: Workflow<IndexWorkflowParams>;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ACCESS_OWNER_EMAIL?: string;
  ACCESS_OWNER_USER_ID?: string;
  FORGE_ORIGIN?: string;
  /** Base64 32-byte key encrypting webhook secrets. */
  FORGE_MASTER_KEY: string;
  /** "test" enables TEST_PRINCIPALS; never set in production. */
  ENVIRONMENT?: string;
  /** Test-only JSON map of bearer token to principal, used instead of Auth. */
  TEST_PRINCIPALS?: string;
  /** Test-only shared secret every request must carry as x-test-gate. */
  TEST_GATE?: string;
  EMBEDDING_MODEL?: string;
  /** Development only: URL of the local Artifacts emulator (test/emulator). */
  ARTIFACTS_EMULATOR?: string;
}

/** Everything a repository-scoped API handler needs. */
export interface RepoContext {
  request: Request;
  env: Env;
  exec: ExecutionContext;
  url: URL;
  repo: RepoRow;
  principal: AuthPrincipal | null;
  /** Effective permission of the caller; null means no access beyond public read. */
  permission: Permission | null;
}
