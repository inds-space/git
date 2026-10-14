-- Mirrors: repositories whose issues, pull requests, discussions, releases and
-- wiki are imported from another forge (GitHub) with their original numbers,
-- authors and dates. external_id is the source's id, so re-imports update
-- rows in place.

ALTER TABLE repositories ADD COLUMN mirror_of TEXT;

ALTER TABLE issue_comments ADD COLUMN external_id TEXT;
ALTER TABLE pull_request_comments ADD COLUMN external_id TEXT;
ALTER TABLE discussion_comments ADD COLUMN external_id TEXT;
ALTER TABLE pull_request_reviews ADD COLUMN external_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS issue_comments_external ON issue_comments(issue_id, external_id) WHERE external_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS pull_request_comments_external ON pull_request_comments(pull_request_id, external_id) WHERE external_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS discussion_comments_external ON discussion_comments(discussion_id, external_id) WHERE external_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS pull_request_reviews_external ON pull_request_reviews(pull_request_id, external_id) WHERE external_id IS NOT NULL;
