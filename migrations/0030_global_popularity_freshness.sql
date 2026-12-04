-- A successful replacement refreshes the entire type, including an empty result.
-- Legacy inputs keep their per-row timestamps until a type is refreshed.
CREATE TABLE global_igdb_popularity_freshness (
  popularity_type INTEGER PRIMARY KEY,
  fetched_at INTEGER NOT NULL
) STRICT;

INSERT INTO schema_version (version) VALUES (30);
