import type { CiRunner as CiRunnerObject } from "./ci/runner.ts";
import type { CiWorkflowParams } from "./ci/workflow.ts";

export type Permission = "read" | "write" | "admin";
export type CiRunner = "sandbox" | "container";

export interface OrganizationMembership {
  id: string;
  name: string;
  slug: string;
  role: string;
}

export interface AuthPrincipal {
  id: string;
  name: string;
  email: string;
  username?: string;
  authType: "session" | "api_key";
  roles: string[];
  permissions: string[];
  organizations: OrganizationMembership[];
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
  ci_runner: CiRunner;
  created_at: string;
  updated_at: string;
}

export interface Env {
  ARTIFACTS: Artifacts;
  DB: D1Database;
  CI_STORAGE: R2Bucket;
  ASSETS: Fetcher;
  CI_RUNNER: DurableObjectNamespace<CiRunnerObject>;
  CI_WORKFLOW: Workflow<CiWorkflowParams>;
  AUTH_ORIGIN?: string;
  FORGE_ORIGIN?: string;
  FORGE_MASTER_KEY: string;
  DEFAULT_CI_RUNNER?: CiRunner;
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
