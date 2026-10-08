// Shapes returned by the forge API (see docs/API.md).

export type Permission = "read" | "write" | "admin";

export interface Organization {
  id: string;
  name: string;
  slug: string;
  role: string;
}

export interface Principal {
  id: string;
  name: string;
  email: string;
  username?: string;
  image?: string | null;
  authType: "session" | "api_key" | "oauth" | "repo_token";
  roles: string[];
  organizations: Organization[];
}

export interface Repo {
  id: number;
  owner_type: "user" | "org";
  owner_slug: string;
  name: string;
  description: string;
  visibility: "public" | "private";
  default_branch: string;
  kind: "repo" | "workspace";
  parent_id: number | null;
  archived: number;
  source_url: string | null;
  star_count: number;
  fork_count: number;
  pushed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface RepoInfo {
  repository: Repo;
  permission: Permission | null;
  cloneUrl: string;
  empty: boolean;
  state: "ready" | "forking" | "importing";
  parent: { fullName: string; visibility: string } | null;
  viewer: { starred: boolean };
}

export interface Person {
  name: string;
  email: string;
  date: string;
}

export interface Commit {
  sha: string;
  tree: string;
  parents: string[];
  subject: string;
  message: string;
  author: Person;
  committer: Person;
}

export interface TreeEntry {
  name: string;
  path: string;
  type: "tree" | "blob" | "gitlink" | "symlink" | string;
  mode: string;
  sha: string;
}

export interface Tree {
  ref: string;
  commit: Commit;
  path: string;
  entries: TreeEntry[];
  readme: string | null;
}

export interface Blob {
  ref: string;
  commit: Commit;
  path: string;
  type: string;
  mode?: string;
  sha: string;
  size: number;
  binary: boolean;
  truncated: boolean;
  content: string | null;
  lfs: { oid: string; size: number; stored: boolean } | null;
}

export interface Branch {
  name: string;
  sha: string;
  default: boolean;
  commit: Commit | null;
}

export interface Branches {
  defaultBranch: string | null;
  branches: Branch[];
  truncated: boolean;
  tags: Array<{ name: string; sha: string }>;
}

export interface DiffLine {
  t: " " | "+" | "-";
  s: string;
}

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface FilePatch {
  path: string;
  status: "added" | "deleted" | "modified" | "renamed";
  oldPath?: string;
  similarity?: number;
  oldMode: string | null;
  newMode: string | null;
  additions: number;
  deletions: number;
  binary: boolean;
  tooLarge: boolean;
  hunks: Hunk[];
}

export interface Comparison {
  base: string;
  head: string;
  mergeBase: string | null;
  status: "ahead" | "behind" | "diverged";
  commits: Commit[];
  commitsTruncated: boolean;
  files: FilePatch[];
  truncated: boolean;
}

export interface Comment {
  id: number;
  author_id: string;
  author_name: string;
  body: string;
  created_at: string;
  updated_at: string;
}

export interface ReviewComment extends Comment {
  path: string | null;
  line: number | null;
  side: "old" | "new" | null;
  commit_sha: string | null;
  review_id: number | null;
  in_reply_to: number | null;
}

export interface Thread {
  id: number;
  number: number;
  author_id: string;
  author_name: string;
  title: string;
  body: string;
  state: string;
  created_at: string;
  updated_at: string;
  closed_at?: string | null;
  comment_count?: number;
  assigned_agent?: string | null;
  category?: string;
}

export interface Pull extends Thread {
  base_branch: string;
  head_branch: string;
  head_repo_id: number | null;
  head_repository: string | null;
  cross_repository: boolean;
  base_sha: string | null;
  head_sha: string | null;
  merge_base_sha: string | null;
  merged_sha: string | null;
  merge_method: "merge" | "squash" | "rebase" | null;
  merged_by: string | null;
  merged_at: string | null;
  draft: boolean;
  agent: string | null;
  context: string | null;
  session_url: string | null;
  workspace_id: string | null;
  head_branch_missing?: boolean;
  base_branch_missing?: boolean;
}

export interface Review {
  id: number;
  author_id: string;
  author_name: string;
  state: "approved" | "changes_requested" | "commented";
  body: string;
  commit_sha: string | null;
  created_at: string;
}

export interface Viewer {
  signedIn: boolean;
  canComment: boolean;
  canEdit: boolean;
  canModerate: boolean;
  id: string | null;
  canMerge?: boolean;
}

export interface ThreadList<T = Thread> {
  items: T[];
  page: number;
  hasMore: boolean;
  counts: Record<string, number>;
}

export interface Mergeability {
  mergeable: boolean;
  reason?: string;
  conflicts?: string[];
  methods?: Array<"merge" | "squash" | "rebase">;
  fastForward?: boolean;
  reviews?: Record<string, number>;
  draft?: boolean;
  base?: string;
  head?: string;
}

export interface Release {
  id: number;
  tag: string;
  name: string;
  body: string;
  draft: boolean;
  prerelease: boolean;
  target_sha: string | null;
  author: string;
  created_at: string;
  published_at: string | null;
  assets: Array<{ id: number; name: string; size: number; content_type: string; download_count: number; created_at: string; url: string }>;
  zipball_url: string;
  tarball_url: string;
}

export interface Hook {
  id: string;
  kind: "webhook" | "agent";
  name: string | null;
  url: string;
  events: string[];
  active: boolean;
  scope: "repo" | "owner";
  createdAt: string;
  updatedAt: string;
}

export interface Delivery {
  id: string;
  event: string;
  status: string;
  attempts: number;
  response_status: number | null;
  response_body: string | null;
  created_at: string;
  delivered_at: string | null;
  next_attempt_at: string | null;
}

export interface Workspace {
  id: string;
  task: string;
  agent: string | null;
  status: "open" | "proposed" | "merged" | "closed";
  base_branch: string;
  branch: string;
  issue: number | null;
  pull_request: number | null;
  repository: string | null;
  clone_url: string | null;
  created_at: string;
  expires_at: string | null;
}

export interface Agent {
  name: string;
  triggers: string[];
  scope: "repo" | "owner";
}

export interface WikiPage {
  slug: string;
  title: string;
  content?: string;
  author_name: string;
  updated_at: string;
}

export interface CodeMatch {
  repository: string;
  path: string;
  lines: Array<{ line: number; text: string }>;
}

export interface SemanticMatch {
  repository: string;
  path: string;
  start_line: number;
  end_line: number;
  score: number;
  text: string | null;
}

export interface GitKey {
  id: string;
  name: string;
  start: string | null;
  expiresAt: string | null;
  createdAt: string;
  lastRequest: string | null;
  permission: Permission;
  repositories: string[] | null;
  scopes: string[];
}

export interface Owner {
  id: string | null;
  type: "user" | "org";
  slug: string;
  name: string;
  avatar_url: string | null;
}
