export type Permission = "read" | "write" | "admin";
export type CiRunner = "sandbox" | "container";

export interface AuthPrincipal {
  id: string;
  username?: string;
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
  AUTH_INTROSPECTION_URL: string;
  FORGE_MASTER_KEY: string;
  DEFAULT_CI_RUNNER?: CiRunner;
}
