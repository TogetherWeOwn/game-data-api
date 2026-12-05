-- Upstream 304 responses per refresh day. The daily confirmation record keeps only the first read of
-- each scope, which follows the 24 hour forced full read, so it cannot measure the 304 share.
ALTER TABLE price_refresh_day ADD COLUMN not_modified_reads INTEGER NOT NULL DEFAULT 0;

INSERT INTO schema_version (version) VALUES (49);
