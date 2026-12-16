-- Holding price alerts through a rollout or a recovery. While the single price_alert_hold row exists, each drop
-- raised is marked held and the drain skips it; drops raised before and deliveries already made go on. Only a
-- verified recovery pass releases a held drop (held = 0); deleting the row ends the hold for new drops.
CREATE TABLE price_alert_hold (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  since INTEGER NOT NULL,
  reason TEXT NOT NULL
) STRICT;

ALTER TABLE price_alert_drops ADD COLUMN held INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER price_alert_hold_drop AFTER INSERT ON price_alert_drops
WHEN EXISTS (SELECT 1 FROM price_alert_hold)
BEGIN
  UPDATE price_alert_drops SET held = 1 WHERE id = NEW.id;
END;
