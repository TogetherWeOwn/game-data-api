-- Inspect the incoming INSERT even on conflict. A previous Worker supplies
-- the default, regardless of which Worker last updated the stored row.
ALTER TABLE price_check ADD COLUMN twogame_versioned INTEGER NOT NULL DEFAULT 0;

-- A successful shard check shares its D1 batch with snapshots and current
-- prices. Roll back all three if the writer cannot order its book. Failure
-- reports (NULL last_success_at) do not publish prices.
CREATE TRIGGER twogame_require_release BEFORE INSERT ON price_check
WHEN NEW.store = '2game' AND NEW.twogame_versioned = 0
  AND NEW.last_success_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM twogame_shard_release
    WHERE region = NEW.region
      AND shard = CAST(substr(NEW.check_key, length('2game:' || NEW.region || ':shard:') + 1) AS INTEGER)
      AND NEW.check_key = '2game:' || NEW.region || ':shard:' || shard
  )
BEGIN
  SELECT RAISE(ABORT, 'unversioned_2game_shard');
END;
