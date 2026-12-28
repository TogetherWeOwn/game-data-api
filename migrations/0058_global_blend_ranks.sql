-- Each hour's snapshot wrote 1,000 entries to an index that only the per-game lookup read, and only for the newest
-- hour. The snapshot's one meta row now maps each subject to its rank, and the lookup reads that.
-- Null on snapshots an older Worker wrote.
ALTER TABLE global_blend_meta ADD COLUMN ranks TEXT;

DROP INDEX global_blend_subject;
