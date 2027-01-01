-- d1: planned index build
-- Only listing pages can repeat a pending signal without confirming it.
CREATE INDEX price_check_listing_time ON price_check(store, region, last_success_at)
WHERE store IN ('gamebillet', 'wingamestore')
  AND (check_key GLOB '*:hot:p*' OR check_key GLOB '*:full:p*');

-- Main compares signal_since (the first sighting), not the latest reconfirmation,
-- and charges attempts after dispatch without checking which signal won.
CREATE TRIGGER protect_exact_listing BEFORE UPDATE ON listing_signal
WHEN OLD.signal_key GLOB 'exact:*' AND (
  (NEW.signal_key <> OLD.signal_key AND NEW.signal_since <= OLD.last_listed_at)
  OR (NEW.signal_key = OLD.signal_key AND NEW.attempts > OLD.attempts)
)
BEGIN
  SELECT RAISE(IGNORE);
END;

-- Legacy details compare read_at > requestedAt before inserting a snapshot.
-- Exact listings store the first admissible millisecond in read_at. Track the
-- offset separately because a real detail can arrive at that very millisecond.
ALTER TABLE listing_signal ADD COLUMN read_offset INTEGER NOT NULL DEFAULT 0;

-- A detail supplies its own request time. A pending listing inherits the
-- previous validation time, without the offset, even on a legacy worker.
CREATE TRIGGER consume_exact_read_offset AFTER UPDATE OF read_at, signal_key ON listing_signal
WHEN OLD.read_offset = 1 AND NEW.read_offset = 1
  AND (NEW.signal_key NOT GLOB 'exact:*' OR NEW.last_listed_at = OLD.last_listed_at)
BEGIN
  UPDATE listing_signal
  SET read_at = CASE WHEN NEW.signal_key GLOB 'exact:*' THEN NEW.read_at ELSE OLD.last_listed_at END,
      read_offset = 0
  WHERE store = NEW.store AND region = NEW.region AND product_id = NEW.product_id;
END;
