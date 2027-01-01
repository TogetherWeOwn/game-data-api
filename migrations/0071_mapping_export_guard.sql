-- Only the first relevant catalog write during an export needs to invalidate it.
CREATE TABLE mapping_export_guard (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  token TEXT NOT NULL,
  dirty INTEGER NOT NULL DEFAULT 0 CHECK (dirty IN (0, 1))
) STRICT;

CREATE TRIGGER mapping_export_game_merge AFTER UPDATE OF merged_into ON games
WHEN OLD.merged_into IS NOT NEW.merged_into
BEGIN
  UPDATE mapping_export_guard SET dirty = 1 WHERE singleton = 1 AND dirty = 0;
END;
