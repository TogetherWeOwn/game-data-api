-- The rising chart reads one page of a snapshot's biggest score gains per window, in index order,
-- instead of scanning and sorting the whole snapshot. Each index holds only rows that gained.
CREATE INDEX global_blend_rising_24h ON global_blend (at, (score - score_24h) DESC, rank) WHERE score > score_24h;
CREATE INDEX global_blend_rising_7d ON global_blend (at, (score - score_7d) DESC, rank) WHERE score > score_7d;

INSERT INTO schema_version (version) VALUES (23);
