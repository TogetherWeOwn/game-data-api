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
