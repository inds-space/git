-- Built-in CI is out of scope; outside systems integrate through webhooks.
DROP TABLE IF EXISTS ci_jobs;
DROP TABLE IF EXISTS ci_runs;
DROP TABLE IF EXISTS ci_secrets;
-- repositories.ci_runner stays as an unused column: SQLite would have to
-- rebuild the table to drop it.

-- Repository lifecycle: forks, agent workspaces, archive, rename/transfer.
ALTER TABLE repositories ADD COLUMN parent_id INTEGER REFERENCES repositories(id) ON DELETE SET NULL;
ALTER TABLE repositories ADD COLUMN kind TEXT NOT NULL DEFAULT 'repo' CHECK (kind IN ('repo', 'workspace'));
ALTER TABLE repositories ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
ALTER TABLE repositories ADD COLUMN source_url TEXT;
ALTER TABLE repositories ADD COLUMN star_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE repositories ADD COLUMN fork_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE repositories ADD COLUMN pushed_at TEXT;
CREATE INDEX IF NOT EXISTS repositories_parent ON repositories(parent_id);

-- Old names keep resolving after a rename or transfer.
CREATE TABLE IF NOT EXISTS repository_redirects (
  owner_slug TEXT NOT NULL COLLATE NOCASE,
  name TEXT NOT NULL COLLATE NOCASE,
  repo_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (owner_slug, name)
);

-- Public profile data for users and organizations, cached from Auth.
CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('user', 'org')),
  slug TEXT NOT NULL COLLATE NOCASE UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  avatar_url TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS stars (
  user_id TEXT NOT NULL,
  repo_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, repo_id)
);
CREATE INDEX IF NOT EXISTS stars_repo ON stars(repo_id);

-- Credentials the forge mints itself, scoped to repositories: deploy keys,
-- agent workspace tokens and agent dispatch tokens. Only a SHA-256 hash is kept.
CREATE TABLE IF NOT EXISTS repo_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('deploy_key', 'workspace', 'agent')),
  repo_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  -- Extra repository the token may read (a workspace's parent).
  read_repo_id INTEGER REFERENCES repositories(id) ON DELETE CASCADE,
  permission TEXT NOT NULL CHECK (permission IN ('read', 'write')),
  -- JSON list of branch globs the token may push; NULL means any branch.
  branches TEXT,
  title TEXT NOT NULL DEFAULT '',
  agent TEXT,
  workspace_id TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT,
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS repo_tokens_repo ON repo_tokens(repo_id, kind);

-- Webhooks and agents. An agent is a webhook that receives work: a task plus
-- a short-lived credential, when it is mentioned, assigned or asked to review.
CREATE TABLE IF NOT EXISTS hooks (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('repo', 'owner')),
  scope_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('webhook', 'agent')),
  name TEXT,
  url TEXT NOT NULL,
  secret_ciphertext TEXT NOT NULL,
  secret_nonce TEXT NOT NULL,
  events TEXT NOT NULL DEFAULT '["*"]',
  active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS hooks_scope ON hooks(scope_type, scope_id);
CREATE UNIQUE INDEX IF NOT EXISTS hooks_agent_name ON hooks(scope_type, scope_id, name) WHERE kind = 'agent';

CREATE TABLE IF NOT EXISTS hook_deliveries (
  id TEXT PRIMARY KEY,
  hook_id TEXT NOT NULL REFERENCES hooks(id) ON DELETE CASCADE,
  repo_id INTEGER,
  event TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  response_status INTEGER,
  response_body TEXT,
  next_attempt_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  delivered_at TEXT
);
CREATE INDEX IF NOT EXISTS hook_deliveries_hook ON hook_deliveries(hook_id, created_at);
CREATE INDEX IF NOT EXISTS hook_deliveries_due ON hook_deliveries(status, next_attempt_at);

-- Agent workspaces: a hidden fork per task, with its own credential.
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  repo_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  fork_repo_id INTEGER REFERENCES repositories(id) ON DELETE SET NULL,
  task TEXT NOT NULL,
  agent TEXT,
  base_branch TEXT NOT NULL,
  branch TEXT NOT NULL,
  issue_number INTEGER,
  pull_number INTEGER,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'proposed', 'merged', 'closed')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT
);
CREATE INDEX IF NOT EXISTS workspaces_repo ON workspaces(repo_id, status);

-- Pull requests: forks, drafts, agent context, assigned agent.
ALTER TABLE pull_requests ADD COLUMN head_repo_id INTEGER REFERENCES repositories(id) ON DELETE SET NULL;
ALTER TABLE pull_requests ADD COLUMN draft INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pull_requests ADD COLUMN agent TEXT;
ALTER TABLE pull_requests ADD COLUMN context TEXT;
ALTER TABLE pull_requests ADD COLUMN session_url TEXT;
ALTER TABLE pull_requests ADD COLUMN workspace_id TEXT;
ALTER TABLE issues ADD COLUMN assigned_agent TEXT;

-- Paths each open pull request touches, for overlap detection.
CREATE TABLE IF NOT EXISTS pull_request_files (
  pull_request_id INTEGER NOT NULL REFERENCES pull_requests(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  PRIMARY KEY (pull_request_id, path)
);
CREATE INDEX IF NOT EXISTS pull_request_files_path ON pull_request_files(path);

-- Reviews and line comments.
CREATE TABLE IF NOT EXISTS pull_request_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pull_request_id INTEGER NOT NULL REFERENCES pull_requests(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK (state IN ('approved', 'changes_requested', 'commented')),
  body TEXT NOT NULL DEFAULT '',
  commit_sha TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS pull_request_reviews_pr ON pull_request_reviews(pull_request_id, id);
ALTER TABLE pull_request_comments ADD COLUMN path TEXT;
ALTER TABLE pull_request_comments ADD COLUMN line INTEGER;
ALTER TABLE pull_request_comments ADD COLUMN side TEXT CHECK (side IN ('old', 'new'));
ALTER TABLE pull_request_comments ADD COLUMN commit_sha TEXT;
ALTER TABLE pull_request_comments ADD COLUMN review_id INTEGER REFERENCES pull_request_reviews(id) ON DELETE SET NULL;
ALTER TABLE pull_request_comments ADD COLUMN in_reply_to INTEGER;

-- Releases with uploaded assets in R2.
CREATE TABLE IF NOT EXISTS releases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  draft INTEGER NOT NULL DEFAULT 0,
  prerelease INTEGER NOT NULL DEFAULT 0,
  target_sha TEXT,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  published_at TEXT,
  UNIQUE (repo_id, tag)
);

CREATE TABLE IF NOT EXISTS release_assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  release_id INTEGER NOT NULL REFERENCES releases(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  r2_key TEXT NOT NULL,
  download_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (release_id, name)
);

-- Git LFS objects; bytes live in R2 under lfs/<oid>, shared by content.
CREATE TABLE IF NOT EXISTS lfs_objects (
  repo_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  oid TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (repo_id, oid)
);

-- Code search over the default branch: full-text (trigram) for the UI,
-- vectors in Vectorize for semantic search through MCP.
CREATE VIRTUAL TABLE IF NOT EXISTS code_fts USING fts5(path, content, repo_id UNINDEXED, tokenize = 'trigram');

CREATE TABLE IF NOT EXISTS search_files (
  repo_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  blob_sha TEXT NOT NULL,
  fts_rowid INTEGER,
  chunks INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (repo_id, path)
);

CREATE TABLE IF NOT EXISTS search_state (
  repo_id INTEGER PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
  branch TEXT NOT NULL,
  indexed_sha TEXT,
  target_sha TEXT,
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'indexing', 'failed')),
  error TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
