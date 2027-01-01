-- A valid book can outlive its replacement. Even a shard containing only refused
-- zeros advances the release without confirming any price in price_check.
CREATE TABLE IF NOT EXISTS twogame_shard_release (
  region TEXT NOT NULL,
  shard INTEGER NOT NULL,
  manifest TEXT NOT NULL,
  generated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY (region, shard)
) STRICT, WITHOUT ROWID;

-- Only a different manifest attempts an update. Abort the entire price batch
-- unless that book is newer, including when both were generated in one second.
CREATE TRIGGER IF NOT EXISTS twogame_release_order BEFORE UPDATE ON twogame_shard_release
WHEN (NEW.generated_at, NEW.revision) <= (OLD.generated_at, OLD.revision)
BEGIN
  SELECT RAISE(ABORT, 'superseded_2game_shard');
END;

-- The previous Worker recorded a check time but no release. Only a book
-- generated after that observation is known to be at least as recent.
CREATE TRIGGER IF NOT EXISTS twogame_first_release BEFORE INSERT ON twogame_shard_release
WHEN NOT EXISTS (
  SELECT 1 FROM twogame_shard_release WHERE region = NEW.region AND shard = NEW.shard
) AND EXISTS (
  SELECT 1 FROM price_check WHERE store = '2game' AND region = NEW.region
    AND check_key = '2game:' || NEW.region || ':shard:' || NEW.shard
    AND last_success_at >= NEW.generated_at * 1000
)
BEGIN
  SELECT RAISE(ABORT, 'superseded_2game_shard');
END;
