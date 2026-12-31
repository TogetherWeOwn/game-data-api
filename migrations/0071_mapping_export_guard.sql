-- Only the first relevant catalog write during an export needs to invalidate it.
CREATE TABLE mapping_export_guard (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  token TEXT NOT NULL,
  dirty INTEGER NOT NULL DEFAULT 0 CHECK (dirty IN (0, 1))
) STRICT;

CREATE TRIGGER mapping_export_link_insert AFTER INSERT ON game_external_ids
WHEN NEW.provider != 'igdb'
BEGIN
  UPDATE mapping_export_guard SET dirty = 1 WHERE singleton = 1 AND dirty = 0;
END;

CREATE TRIGGER mapping_export_link_delete AFTER DELETE ON game_external_ids
WHEN OLD.provider != 'igdb'
BEGIN
  UPDATE mapping_export_guard SET dirty = 1 WHERE singleton = 1 AND dirty = 0;
END;

CREATE TRIGGER mapping_export_link_update AFTER UPDATE OF provider, external_id, game_id ON game_external_ids
WHEN (OLD.provider != 'igdb' OR NEW.provider != 'igdb')
  AND (OLD.provider IS NOT NEW.provider OR OLD.external_id IS NOT NEW.external_id OR OLD.game_id IS NOT NEW.game_id)
BEGIN
  UPDATE mapping_export_guard SET dirty = 1 WHERE singleton = 1 AND dirty = 0;
END;

CREATE TRIGGER mapping_export_game_merge AFTER UPDATE OF merged_into ON games
WHEN OLD.merged_into IS NOT NEW.merged_into
BEGIN
  UPDATE mapping_export_guard SET dirty = 1 WHERE singleton = 1 AND dirty = 0;
END;
