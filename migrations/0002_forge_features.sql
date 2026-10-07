-- Display names are snapshotted at write time: Auth stays the only identity
-- store, and lists do not need a round trip to Auth per author.
ALTER TABLE issues ADD COLUMN author_name TEXT NOT NULL DEFAULT '';
ALTER TABLE issue_comments ADD COLUMN author_name TEXT NOT NULL DEFAULT '';
ALTER TABLE pull_requests ADD COLUMN author_name TEXT NOT NULL DEFAULT '';
ALTER TABLE pull_request_comments ADD COLUMN author_name TEXT NOT NULL DEFAULT '';
ALTER TABLE discussions ADD COLUMN author_name TEXT NOT NULL DEFAULT '';
ALTER TABLE discussion_comments ADD COLUMN author_name TEXT NOT NULL DEFAULT '';
ALTER TABLE wiki_pages ADD COLUMN author_name TEXT NOT NULL DEFAULT '';

ALTER TABLE discussions ADD COLUMN closed_at TEXT;

ALTER TABLE pull_requests ADD COLUMN merge_base_sha TEXT;
ALTER TABLE pull_requests ADD COLUMN merge_method TEXT CHECK (merge_method IN ('merge', 'squash', 'rebase'));
ALTER TABLE pull_requests ADD COLUMN merged_by TEXT;
ALTER TABLE pull_requests ADD COLUMN merged_at TEXT;
ALTER TABLE pull_requests ADD COLUMN closed_at TEXT;

ALTER TABLE ci_runs ADD COLUMN pull_request_number INTEGER;
ALTER TABLE ci_runs ADD COLUMN actor_id TEXT;
ALTER TABLE ci_runs ADD COLUMN config TEXT;
ALTER TABLE ci_runs ADD COLUMN error TEXT;
ALTER TABLE ci_jobs ADD COLUMN artifact_key TEXT;
ALTER TABLE ci_jobs ADD COLUMN artifact_size INTEGER;

CREATE INDEX IF NOT EXISTS issues_repo_state ON issues(repo_id, state, number);
CREATE INDEX IF NOT EXISTS issue_comments_issue ON issue_comments(issue_id, id);
CREATE INDEX IF NOT EXISTS pull_requests_repo_state ON pull_requests(repo_id, state, number);
CREATE INDEX IF NOT EXISTS pull_requests_head ON pull_requests(repo_id, head_branch, state);
CREATE INDEX IF NOT EXISTS pull_requests_base ON pull_requests(repo_id, base_branch, state);
CREATE INDEX IF NOT EXISTS pull_request_comments_pr ON pull_request_comments(pull_request_id, id);
CREATE INDEX IF NOT EXISTS discussions_repo_state ON discussions(repo_id, state, number);
CREATE INDEX IF NOT EXISTS discussion_comments_discussion ON discussion_comments(discussion_id, id);
CREATE INDEX IF NOT EXISTS ci_runs_repo_created ON ci_runs(repo_id, created_at);
CREATE INDEX IF NOT EXISTS ci_runs_repo_commit ON ci_runs(repo_id, commit_sha);
CREATE INDEX IF NOT EXISTS ci_jobs_run ON ci_jobs(run_id);
