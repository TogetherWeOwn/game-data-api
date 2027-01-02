-- Older Workers can still publish links during rollout. Guard the exported
-- columns at the table, including moves into or out of an exported provider.
DROP TRIGGER mapping_export_psn_insert;
DROP TRIGGER mapping_export_psn_delete;
DROP TRIGGER mapping_export_psn_update;

CREATE TRIGGER mapping_export_link_insert AFTER INSERT ON game_external_ids
WHEN NEW.provider <> 'igdb'
BEGIN
  UPDATE mapping_export_guard SET dirty = 1 WHERE singleton = 1 AND dirty = 0;
END;

CREATE TRIGGER mapping_export_link_delete AFTER DELETE ON game_external_ids
WHEN OLD.provider <> 'igdb'
BEGIN
  UPDATE mapping_export_guard SET dirty = 1 WHERE singleton = 1 AND dirty = 0;
END;

CREATE TRIGGER mapping_export_link_update AFTER UPDATE OF provider, external_id, game_id ON game_external_ids
WHEN (OLD.provider <> 'igdb' OR NEW.provider <> 'igdb')
  AND (OLD.provider, OLD.external_id, OLD.game_id) IS NOT (NEW.provider, NEW.external_id, NEW.game_id)
BEGIN
  UPDATE mapping_export_guard SET dirty = 1 WHERE singleton = 1 AND dirty = 0;
END;
