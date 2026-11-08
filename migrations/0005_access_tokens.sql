CREATE TABLE IF NOT EXISTS git_personal_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  start TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  permission TEXT NOT NULL CHECK(permission IN ('read','write','admin')),
  repositories TEXT,
  scopes TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT NOT NULL,
  last_request TEXT
);
CREATE INDEX IF NOT EXISTS git_personal_tokens_user ON git_personal_tokens(user_id);
