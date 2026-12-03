ALTER TABLE games ADD COLUMN igdb_metadata_at INTEGER;

CREATE TABLE igdb_dump_refresh (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  state TEXT NOT NULL CHECK (json_valid(state))
) STRICT;

INSERT INTO igdb_dump_refresh (id, state) VALUES (1, '{"status":"pending"}');
INSERT INTO schema_version (version) VALUES (9);
