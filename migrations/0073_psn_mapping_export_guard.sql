-- Reconciliation and replay can run in older Workers during rollout.
-- Guard actual PSN mapping changes without disturbing their changes() checks.
CREATE TRIGGER mapping_export_psn_insert AFTER INSERT ON game_external_ids
WHEN NEW.provider = 'psn'
BEGIN
  UPDATE mapping_export_guard SET dirty = 1 WHERE singleton = 1 AND dirty = 0;
END;

CREATE TRIGGER mapping_export_psn_delete AFTER DELETE ON game_external_ids
WHEN OLD.provider = 'psn'
BEGIN
  UPDATE mapping_export_guard SET dirty = 1 WHERE singleton = 1 AND dirty = 0;
END;

CREATE TRIGGER mapping_export_psn_update AFTER UPDATE OF provider, external_id, game_id ON game_external_ids
WHEN (OLD.provider = 'psn' OR NEW.provider = 'psn')
  AND (OLD.provider, OLD.external_id, OLD.game_id) IS NOT (NEW.provider, NEW.external_id, NEW.game_id)
BEGIN
  UPDATE mapping_export_guard SET dirty = 1 WHERE singleton = 1 AND dirty = 0;
END;
