-- The source and previous success of each check's last successful read, kept on the row every read
-- already updates. A reading that commits after another reader's newer read is recorded at its own time,
-- and that reader's confirmation is written back from its exact source, fetch step and sellability.
-- previous_success_at is 0 when no earlier read succeeded. source_read_at is the read these columns
-- describe: code from before this migration (a row read before it, or a rollback) updates last_success_at
-- without them, so they count only while source_read_at = last_success_at.
ALTER TABLE price_check ADD COLUMN source_ref TEXT;
ALTER TABLE price_check ADD COLUMN source_route TEXT;
ALTER TABLE price_check ADD COLUMN fetch_step TEXT;
ALTER TABLE price_check ADD COLUMN api_sellable INTEGER;
ALTER TABLE price_check ADD COLUMN previous_success_at INTEGER;
ALTER TABLE price_check ADD COLUMN source_read_at INTEGER;
-- What the check still knows of its earlier reads, as JSON. `confirmed` holds each product's confirmation
-- before the one in price_check.confirmed, or its last one for a day after the check stops listing it. A
-- product confirmed since `tracedSince` is in one of the two maps, and since `completeSince` they miss none
-- of its confirmations. `times` and `lastTimes` are the answer times of the read before the last and of the
-- last; `sourceRef`, `route`, `fetchStep`, `apiSellable` and `previousSuccessAt` describe the former (NULL
-- where not recorded). A reading that commits after newer reads of any check, its own included, is ordered
-- by these confirmations, or kept as a price_point when they cannot prove how long it held. An older
-- response of the check itself takes its place among them, and `olderReads` counts those. It all counts only
-- while source_read_at = last_success_at.
ALTER TABLE price_check ADD COLUMN previous_read TEXT;

-- A valid reading that cannot be placed in game_price_snapshot without guessing how long it held: it
-- commits after a newer reading it cannot be ordered against, or another reader read the product at the
-- same instant and the recorded price there differs (conflict = 1). That other reader's unchanged
-- confirmation is kept here too, so both sides of the conflict are exported. History lists a point at its
-- own time. It never sets the current price, a low or an alert. A reading is identified by its reader's
-- check key, so distinct readings of one instant are all kept and a delivered-again reading writes
-- nothing. The source columns are NULL when that read recorded none. A private or affiliate-feed reading is
-- kept here as its reader's point with its member price, never public, so it cannot collide with a public
-- snapshot of its instant. A private snapshot stored before this migration moves here unchanged, with an
-- empty check key, when a public reading meets it.
CREATE TABLE price_point (
  store TEXT NOT NULL,
  product_id TEXT NOT NULL,
  region TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  check_key TEXT NOT NULL,
  state_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('priced', 'no_price', 'unavailable')),
  currency TEXT,
  initial_minor INTEGER,
  final_minor INTEGER,
  discount_percent INTEGER,
  sale_ends_at INTEGER,
  source_ref TEXT,
  source_route TEXT CHECK (source_route IN ('store_api', 'scrape', 'affiliate_feed')),
  fetch_step TEXT CHECK (fetch_step IN ('direct', 'home_proxy')),
  api_sellable INTEGER CHECK (api_sellable IN (0, 1)),
  member_program TEXT,
  member_price_minor INTEGER,
  member_price_ends_at INTEGER,
  conflict INTEGER NOT NULL CHECK (conflict IN (0, 1)),
  PRIMARY KEY (store, product_id, region, observed_at, check_key, state_key)
) STRICT, WITHOUT ROWID;

-- A move can shrink a published day or leave its count unchanged. Keep it pending until
-- publication finishes, even if the writer stops immediately after committing the move.
CREATE TABLE price_archive_move (
  store TEXT NOT NULL,
  day TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY (store, day)
) STRICT, WITHOUT ROWID;

-- Match offer() and validStoredAmountsSql in refresh.ts and money.ts. Non-priced
-- snapshots still break a run of equal prices.
CREATE VIEW public_low_history AS
SELECT * FROM game_price_snapshot
WHERE api_sellable = 1 AND source_route != 'affiliate_feed'
  AND (status != 'priced' OR (
    initial_minor BETWEEN 0 AND 10000000000 AND final_minor BETWEEN 0 AND initial_minor
    AND discount_percent BETWEEN 0 AND 100 AND CASE
      WHEN final_minor = 0 THEN discount_percent = CASE WHEN initial_minor = 0 THEN 0 ELSE 100 END
      WHEN final_minor = initial_minor THEN discount_percent = 0
      ELSE discount_percent < 100 AND ABS(discount_percent * initial_minor - 100 * (initial_minor - final_minor)) <= initial_minor
    END));

-- Before this migration a private or affiliate-feed reading set the current price and dated its first sighting
-- and low, and the next public price was dated against it: a public row could show a private low or date, or
-- restart a public low that a private reading only interrupted. Such a row is dated from public snapshots alone,
-- as the writer dates them: the first public snapshot, and the lowest public price since the newest public
-- price's currency last changed, from the latest public snapshot of that price whose previous public snapshot
-- had another price. A private reading only reaches a public row through a private current row turning public
-- again, so the trigger repairs that turn, whichever writer makes it (one from before this migration during a
-- rollback, or the rebuild in refresh.ts), and the update repairs public rows stored with any private snapshot.
CREATE TRIGGER price_current_public_dates AFTER UPDATE ON price_current
WHEN NEW.api_sellable = 1 AND NEW.source_route != 'affiliate_feed'
  AND NOT (OLD.api_sellable = 1 AND OLD.source_route != 'affiliate_feed')
BEGIN
  UPDATE price_current SET
  first_seen_at = (SELECT MIN(g.observed_at) FROM game_price_snapshot g WHERE g.store = NEW.store AND g.region = NEW.region AND g.product_id = NEW.product_id AND g.api_sellable = 1 AND g.source_route != 'affiliate_feed'),
  (low_currency, low_minor, low_since) = (SELECT s.currency, s.final_minor, (
      SELECT MAX(g.observed_at) FROM public_low_history g
      WHERE g.store = NEW.store AND g.region = NEW.region AND g.product_id = NEW.product_id AND g.status = 'priced'
        AND g.currency = s.currency AND g.final_minor = s.final_minor AND g.observed_at > s.after
        AND (SELECT p.status = 'priced' AND p.currency = g.currency AND p.final_minor = g.final_minor
          FROM public_low_history p WHERE p.store = g.store AND p.region = g.region AND p.product_id = g.product_id
            AND p.observed_at < g.observed_at
          ORDER BY p.observed_at DESC LIMIT 1) IS NOT 1)
    FROM (SELECT n.currency, n.after, (SELECT MIN(g.final_minor) FROM public_low_history g
        WHERE g.store = NEW.store AND g.region = NEW.region AND g.product_id = NEW.product_id AND g.status = 'priced' AND g.currency = n.currency AND g.observed_at > n.after) AS final_minor
      FROM (SELECT g.currency, COALESCE((SELECT MAX(h.observed_at) FROM public_low_history h
          WHERE h.store = g.store AND h.region = g.region AND h.product_id = g.product_id
            AND h.status = 'priced' AND h.currency != g.currency), -1) AS after
        FROM public_low_history g WHERE g.store = NEW.store AND g.region = NEW.region AND g.product_id = NEW.product_id AND g.status = 'priced'
        ORDER BY g.observed_at DESC LIMIT 1) AS n) AS s)
  WHERE store = NEW.store AND region = NEW.region AND product_id = NEW.product_id;
END;

UPDATE price_current SET
  first_seen_at = (SELECT MIN(g.observed_at) FROM game_price_snapshot g WHERE g.store = price_current.store AND g.region = price_current.region AND g.product_id = price_current.product_id AND g.api_sellable = 1 AND g.source_route != 'affiliate_feed'),
  (low_currency, low_minor, low_since) = (SELECT s.currency, s.final_minor, (
      SELECT MAX(g.observed_at) FROM public_low_history g
      WHERE g.store = price_current.store AND g.region = price_current.region AND g.product_id = price_current.product_id AND g.status = 'priced'
        AND g.currency = s.currency AND g.final_minor = s.final_minor AND g.observed_at > s.after
        AND (SELECT p.status = 'priced' AND p.currency = g.currency AND p.final_minor = g.final_minor
          FROM public_low_history p WHERE p.store = g.store AND p.region = g.region AND p.product_id = g.product_id
            AND p.observed_at < g.observed_at
          ORDER BY p.observed_at DESC LIMIT 1) IS NOT 1)
    FROM (SELECT n.currency, n.after, (SELECT MIN(g.final_minor) FROM public_low_history g
        WHERE g.store = price_current.store AND g.region = price_current.region AND g.product_id = price_current.product_id AND g.status = 'priced' AND g.currency = n.currency AND g.observed_at > n.after) AS final_minor
      FROM (SELECT g.currency, COALESCE((SELECT MAX(h.observed_at) FROM public_low_history h
          WHERE h.store = g.store AND h.region = g.region AND h.product_id = g.product_id
            AND h.status = 'priced' AND h.currency != g.currency), -1) AS after
        FROM public_low_history g WHERE g.store = price_current.store AND g.region = price_current.region AND g.product_id = price_current.product_id AND g.status = 'priced'
        ORDER BY g.observed_at DESC LIMIT 1) AS n) AS s)
WHERE price_current.api_sellable = 1 AND price_current.source_route != 'affiliate_feed'
  AND EXISTS (SELECT 1 FROM game_price_snapshot h WHERE h.store = price_current.store
    AND h.region = price_current.region AND h.product_id = price_current.product_id
    AND NOT (h.api_sellable = 1 AND h.source_route != 'affiliate_feed'));
