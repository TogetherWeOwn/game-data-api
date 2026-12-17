-- Holding price alerts through a rollout or a recovery. While the price_alert_hold row is not lifted, each drop raised
-- is marked held and the drain skips it; drops raised before and deliveries already made go on. Only a verified
-- recovery pass releases a held drop (held = 0). The row names its evidence, so every export and snapshot taken under
-- it carries the same boundaries: token is random per hold, start_sha and start_after name the starting export taken
-- before it, held_after and lifted_through are the capture's last seq when it began and when it was lifted.
CREATE TABLE price_alert_hold (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token TEXT NOT NULL,
  since INTEGER NOT NULL,
  reason TEXT NOT NULL,
  start_sha TEXT NOT NULL,
  start_after INTEGER NOT NULL,
  held_after INTEGER NOT NULL,
  lifted_through INTEGER
) STRICT;

ALTER TABLE price_alert_drops ADD COLUMN held INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER price_alert_hold_drop AFTER INSERT ON price_alert_drops
WHEN EXISTS (SELECT 1 FROM price_alert_hold WHERE lifted_through IS NULL)
BEGIN
  UPDATE price_alert_drops SET held = 1 WHERE id = NEW.id;
END;
