-- A valid book can outlive its replacement. Even a shard containing only refused
-- zeros advances the release without confirming any price in price_check.
CREATE TABLE twogame_shard_release (
  region TEXT NOT NULL,
  shard INTEGER NOT NULL,
  manifest TEXT NOT NULL,
  generated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY (region, shard)
) STRICT, WITHOUT ROWID;

-- Only a different manifest attempts an update. Abort the entire price batch
-- unless that book is newer, including when both were generated in one second.
CREATE TRIGGER twogame_release_order BEFORE UPDATE ON twogame_shard_release
WHEN (NEW.generated_at, NEW.revision) <= (OLD.generated_at, OLD.revision)
BEGIN
  SELECT RAISE(ABORT, 'superseded_2game_shard');
END;
