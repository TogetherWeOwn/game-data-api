-- Each Global snapshot row carries its 24 h and 7 d comparison, worked out once when the hour is
-- written (best earlier rank across the game's identities), so chart reads never join history.
-- Null on rows written before this migration and when no comparison snapshot existed.
ALTER TABLE global_blend ADD COLUMN rank_24h INTEGER;
ALTER TABLE global_blend ADD COLUMN score_24h REAL;
ALTER TABLE global_blend ADD COLUMN rank_7d INTEGER;
ALTER TABLE global_blend ADD COLUMN score_7d REAL;

-- The comparison snapshots each hour's changes were measured against, committed with its rows, so a
-- read reports the comparison that was used. A snapshot without this row (written before this
-- migration) reports none.
CREATE TABLE global_blend_meta (
  at INTEGER PRIMARY KEY,
  at_24h INTEGER,
  at_7d INTEGER
);

INSERT INTO schema_version (version) VALUES (21);
