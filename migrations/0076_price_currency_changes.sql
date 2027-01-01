-- Only adjacent eligible observations with different currencies need evidence.
-- Keep public and internal histories separate (eligibleLow in low-replay.ts).
CREATE VIEW price_low_observation AS
SELECT store, product_id, region, observed_at, currency,
       api_sellable = 1 AND source_route != 'affiliate_feed' AS public
FROM game_price_snapshot
WHERE status = 'priced' AND initial_minor BETWEEN 0 AND 10000000000
  AND final_minor BETWEEN 0 AND initial_minor AND discount_percent BETWEEN 0 AND 100
  AND CASE
    WHEN final_minor = 0 THEN discount_percent = CASE WHEN initial_minor = 0 THEN 0 ELSE 100 END
    WHEN final_minor = initial_minor THEN discount_percent = 0
    ELSE discount_percent < 100 AND ABS(discount_percent * initial_minor
      - 100 * (initial_minor - final_minor)) <= initial_minor
  END;

CREATE TABLE price_currency_change (
  store TEXT NOT NULL,
  product_id TEXT NOT NULL,
  region TEXT NOT NULL,
  internal INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  currency TEXT NOT NULL,
  previous_at INTEGER NOT NULL,
  PRIMARY KEY (store, product_id, region, internal, observed_at)
) STRICT, WITHOUT ROWID;

-- Inserting or removing a point only changes its own predecessor link
-- and that of its immediate successor. Rebuild those links atomically.
CREATE VIEW price_currency_link AS
SELECT s.store, s.product_id, s.region, mode.internal, s.observed_at, s.currency, p.observed_at AS previous_at
FROM (SELECT 0 AS internal UNION ALL SELECT 1) mode
CROSS JOIN price_low_observation s
CROSS JOIN price_low_observation p
WHERE (mode.internal OR s.public)
  AND p.store=s.store AND p.product_id=s.product_id AND p.region=s.region
  AND p.observed_at=(
    SELECT h.observed_at FROM price_low_observation h
    WHERE h.store=s.store AND h.product_id=s.product_id AND h.region=s.region
      AND h.observed_at<s.observed_at AND (mode.internal OR h.public)
    ORDER BY h.observed_at DESC LIMIT 1
  ) AND p.currency != s.currency;

INSERT INTO price_currency_change SELECT * FROM price_currency_link;

CREATE TRIGGER price_currency_on_insert AFTER INSERT ON game_price_snapshot
WHEN NEW.status='priced'
BEGIN
  DELETE FROM price_currency_change
  WHERE store=NEW.store AND product_id=NEW.product_id AND region=NEW.region
    AND internal IN (0, 1) AND observed_at >= NEW.observed_at AND previous_at <= NEW.observed_at;
  INSERT INTO price_currency_change SELECT * FROM price_currency_link
  WHERE store=NEW.store AND product_id=NEW.product_id AND region=NEW.region AND observed_at=NEW.observed_at;
  INSERT INTO price_currency_change SELECT * FROM price_currency_link
  WHERE store=NEW.store AND product_id=NEW.product_id AND region=NEW.region
    AND observed_at=(
      SELECT h.observed_at FROM price_low_observation h
      WHERE store=NEW.store AND product_id=NEW.product_id AND region=NEW.region
        AND h.observed_at>NEW.observed_at AND (internal OR h.public)
      ORDER BY h.observed_at LIMIT 1
    );
END;

CREATE TRIGGER price_currency_on_delete AFTER DELETE ON game_price_snapshot
WHEN OLD.status='priced'
BEGIN
  DELETE FROM price_currency_change
  WHERE store=OLD.store AND product_id=OLD.product_id AND region=OLD.region
    AND internal IN (0, 1) AND observed_at >= OLD.observed_at AND previous_at <= OLD.observed_at;
  INSERT INTO price_currency_change SELECT * FROM price_currency_link
  WHERE store=OLD.store AND product_id=OLD.product_id AND region=OLD.region
    AND observed_at=(
      SELECT h.observed_at FROM price_low_observation h
      WHERE store=OLD.store AND product_id=OLD.product_id AND region=OLD.region
        AND h.observed_at>OLD.observed_at AND (internal OR h.public)
      ORDER BY h.observed_at LIMIT 1
    );
END;
