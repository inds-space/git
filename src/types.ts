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
}

export interface Env {
  ARTIFACTS: Artifacts;
  DB: D1Database;
  CI_STORAGE: R2Bucket;
  AUTH_ORIGIN?: string;
  FORGE_MASTER_KEY: string;
  DEFAULT_CI_RUNNER?: CiRunner;
}
