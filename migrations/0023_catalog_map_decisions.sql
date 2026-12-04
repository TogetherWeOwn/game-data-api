-- GDA-MAP 2/2: a Workers AI decision model (Clef) picks among a review row's candidates. A pick at
-- or above the confidence threshold is `applied` (the row's product links to `game_id`); anything
-- else stays `review` for an operator and is never applied. A row whose title or candidates change
-- loses its decision and is judged again.
ALTER TABLE catalog_map_review ADD COLUMN decision TEXT CHECK (decision IN ('applied', 'review'));
ALTER TABLE catalog_map_review ADD COLUMN game_id TEXT;
ALTER TABLE catalog_map_review ADD COLUMN confidence REAL;
ALTER TABLE catalog_map_review ADD COLUMN decided_at INTEGER;
-- The model that decided, or why none could (`error:<reason>`).
ALTER TABLE catalog_map_review ADD COLUMN decided_by TEXT;
-- Failed or unreadable model answers so far; after MAX_ATTEMPTS the row is left for review.
ALTER TABLE catalog_map_review ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;

CREATE INDEX catalog_map_review_undecided ON catalog_map_review(attempts, observed_at) WHERE decision IS NULL;

INSERT INTO schema_version (version) VALUES (23);
