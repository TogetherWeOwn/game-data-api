-- Only adjacent eligible observations with different currencies need evidence.
-- Keep public and internal histories separate (eligibleLow in low-replay.ts).
CREATE VIEW price_low_observation AS
SELECT store, product_id, region, observed_at, currency,
       api_sellable = 1 AND source_route != 'affiliate_feed' AS public
FROM game_price_snapshot
WHERE currency IN ('USD', 'GBP', 'EUR', 'JPY', 'BRL', 'CAD', 'AUD', 'NZD', 'CHF', 'PLN', 'CNY', 'RUB', 'KRW', 'INR', 'MXN', 'SEK', 'NOK', 'DKK', 'TRY', 'CZK', 'HUF', 'UAH', 'HKD', 'TWD', 'SGD', 'MYR', 'IDR', 'PHP', 'THB', 'ARS', 'CLP', 'COP', 'PEN', 'UYU', 'CRC')
  AND status = 'priced' AND initial_minor BETWEEN 0 AND 10000000000
  AND final_minor BETWEEN 0 AND initial_minor AND discount_percent BETWEEN 0 AND 100
  AND CASE
    WHEN final_minor = 0 THEN discount_percent = CASE WHEN initial_minor = 0 THEN 0 ELSE 100 END
    WHEN final_minor = initial_minor THEN discount_percent = 0
    ELSE discount_percent < 100 AND ABS(discount_percent * initial_minor
      - 100 * (initial_minor - final_minor)) <= initial_minor
  END;

-- A legacy writer reset the shared minimum even on invalid foreign prices.
-- A later same-currency price can precede the cached low, so check the
-- entire prefix. Replay honors genuine currency changes. Keep the floor
-- when a foreign minimum or rolling candidate has lost its snapshot.
-- A cheaper malformed price can replace both records of a deleted reset.
-- Only unsupported currencies could never have been genuine resets.
UPDATE price_current AS c SET low_replay_from = first_seen_at
WHERE low_replay_from IS NOT NULL AND (
  SELECT MAX(h.currency IN ('USD', 'GBP', 'EUR', 'JPY', 'BRL', 'CAD', 'AUD', 'NZD', 'CHF', 'PLN', 'CNY', 'RUB', 'KRW', 'INR', 'MXN', 'SEK', 'NOK', 'DKK', 'TRY', 'CZK', 'HUF', 'UAH', 'HKD', 'TWD', 'SGD', 'MYR', 'IDR', 'PHP', 'THB', 'ARS', 'CLP', 'COP', 'PEN', 'UYU', 'CRC')) FROM game_price_snapshot h
  WHERE h.store=c.store AND h.product_id=c.product_id AND h.region=c.region
    AND h.status='priced' AND h.observed_at<c.low_since
    AND h.currency != c.low_currency AND NOT (
      h.currency IN ('USD', 'GBP', 'EUR', 'JPY', 'BRL', 'CAD', 'AUD', 'NZD', 'CHF', 'PLN', 'CNY', 'RUB', 'KRW', 'INR', 'MXN', 'SEK', 'NOK', 'DKK', 'TRY', 'CZK', 'HUF', 'UAH', 'HKD', 'TWD', 'SGD', 'MYR', 'IDR', 'PHP', 'THB', 'ARS', 'CLP', 'COP', 'PEN', 'UYU', 'CRC')
      AND h.initial_minor BETWEEN 0 AND 10000000000
      AND h.final_minor BETWEEN 0 AND h.initial_minor AND h.discount_percent BETWEEN 0 AND 100
      AND CASE
        WHEN h.final_minor = 0 THEN h.discount_percent = CASE WHEN h.initial_minor = 0 THEN 0 ELSE 100 END
        WHEN h.final_minor = h.initial_minor THEN h.discount_percent = 0
        ELSE h.discount_percent < 100 AND ABS(h.discount_percent * h.initial_minor
          - 100 * (h.initial_minor - h.final_minor)) <= h.initial_minor
      END
    )
) = 0 AND NOT EXISTS (
  SELECT 1 FROM price_history_candidate q
  WHERE q.store=c.store AND q.product_id=c.product_id AND q.region=c.region
    AND q.currency != c.low_currency AND q.observed_at<c.low_since AND NOT EXISTS (
      SELECT 1 FROM game_price_snapshot s
      WHERE s.store=q.store AND s.product_id=q.product_id AND s.region=q.region
        AND s.observed_at=q.observed_at AND s.currency=q.currency
    )
) AND NOT EXISTS (
  SELECT 1 FROM price_history_minimum m
  WHERE m.store=c.store AND m.product_id=c.product_id AND m.region=c.region
    AND m.scope='all-time' AND m.currency != c.low_currency AND NOT EXISTS (
      SELECT 1 FROM game_price_snapshot s
      WHERE s.store=m.store AND s.product_id=m.product_id AND s.region=m.region
        AND s.observed_at=m.observed_at AND s.currency=m.currency
    )
);

-- Store eligible endpoints beside skipped rows. When the immediate raw
-- neighbour is ineligible, the nearest endpoint is the nearest eligible row.
-- Redundant endpoints remain valid until their own snapshot is deleted.
CREATE TABLE price_low_endpoint (
  store TEXT NOT NULL, product_id TEXT NOT NULL, region TEXT NOT NULL,
  internal INTEGER NOT NULL, observed_at INTEGER NOT NULL,
  PRIMARY KEY (store, product_id, region, internal, observed_at)
) STRICT, WITHOUT ROWID;

-- Each raw pair contributes only its eligible side, and only if the
-- other side is skipped in that view. Insertion splits one pair into
-- two, deletion joins two pairs into one.
CREATE VIEW price_low_boundary AS
SELECT a.store, a.product_id, a.region, mode.internal, a.observed_at AS left_at,
       coalesce(l.observed_at, r.observed_at) AS endpoint
FROM (SELECT 0 AS internal UNION ALL SELECT 1) mode
CROSS JOIN game_price_snapshot a
CROSS JOIN game_price_snapshot b
LEFT JOIN price_low_observation l
  ON l.store=a.store AND l.product_id=a.product_id AND l.region=a.region
  AND l.observed_at=a.observed_at AND (mode.internal OR l.public)
LEFT JOIN price_low_observation r
  ON r.store=b.store AND r.product_id=b.product_id AND r.region=b.region
  AND r.observed_at=b.observed_at AND (mode.internal OR r.public)
WHERE b.store=a.store AND b.product_id=a.product_id AND b.region=a.region
  AND b.observed_at=(
    SELECT n.observed_at FROM game_price_snapshot n
    WHERE n.store=a.store AND n.product_id=a.product_id AND n.region=a.region
      AND n.observed_at>a.observed_at ORDER BY n.observed_at LIMIT 1
  ) AND (l.observed_at IS NULL) != (r.observed_at IS NULL);

WITH candidate AS MATERIALIZED (
  SELECT DISTINCT s.store, s.product_id, s.region
  FROM game_price_snapshot s
  WHERE (
    s.status != 'priced' OR s.api_sellable != 1 OR s.source_route = 'affiliate_feed'
    OR s.currency NOT IN ('USD', 'GBP', 'EUR', 'JPY', 'BRL', 'CAD', 'AUD', 'NZD', 'CHF', 'PLN', 'CNY', 'RUB', 'KRW', 'INR', 'MXN', 'SEK', 'NOK', 'DKK', 'TRY', 'CZK', 'HUF', 'UAH', 'HKD', 'TWD', 'SGD', 'MYR', 'IDR', 'PHP', 'THB', 'ARS', 'CLP', 'COP', 'PEN', 'UYU', 'CRC')
    OR s.initial_minor NOT BETWEEN 0 AND 10000000000
    OR s.final_minor NOT BETWEEN 0 AND s.initial_minor
    OR s.discount_percent NOT BETWEEN 0 AND 100
    OR NOT CASE
      WHEN s.final_minor = 0 THEN s.discount_percent = CASE WHEN s.initial_minor = 0 THEN 0 ELSE 100 END
      WHEN s.final_minor = s.initial_minor THEN s.discount_percent = 0
      ELSE s.discount_percent < 100 AND ABS(s.discount_percent * s.initial_minor
        - 100 * (s.initial_minor - s.final_minor)) <= s.initial_minor
    END
  ) AND EXISTS (
    SELECT 1 FROM price_low_observation p
    WHERE p.store = s.store AND p.product_id = s.product_id AND p.region = s.region
  )
)
INSERT OR IGNORE INTO price_low_endpoint
SELECT b.store, b.product_id, b.region, b.internal, b.endpoint
FROM candidate c
CROSS JOIN price_low_boundary b
WHERE b.store = c.store AND b.product_id = c.product_id AND b.region = c.region;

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
  AND p.observed_at=coalesce((
    SELECT h.observed_at FROM price_low_observation h
    WHERE h.store=s.store AND h.product_id=s.product_id AND h.region=s.region
      AND h.observed_at=(
        SELECT r.observed_at FROM game_price_snapshot r
        WHERE r.store=s.store AND r.product_id=s.product_id AND r.region=s.region
          AND r.observed_at<s.observed_at ORDER BY r.observed_at DESC LIMIT 1
      )
      AND (mode.internal OR h.public)
  ), (
    SELECT e.observed_at FROM price_low_endpoint e
    WHERE e.store=s.store AND e.product_id=s.product_id AND e.region=s.region
      AND e.internal=mode.internal AND e.observed_at<s.observed_at
    ORDER BY e.observed_at DESC LIMIT 1
  )) AND p.currency != s.currency;

WITH multi AS MATERIALIZED (
  SELECT store, product_id, region
  FROM game_price_snapshot
  WHERE currency IS NOT NULL
  GROUP BY store, product_id, region
  HAVING MIN(currency) != MAX(currency)
)
INSERT INTO price_currency_change
SELECT l.store, l.product_id, l.region, l.internal, l.observed_at, l.currency, l.previous_at
FROM multi m
CROSS JOIN price_currency_link l
WHERE l.store = m.store AND l.product_id = m.product_id AND l.region = m.region;

CREATE TRIGGER price_currency_on_insert AFTER INSERT ON game_price_snapshot
BEGIN
  INSERT OR IGNORE INTO price_low_endpoint
  SELECT store, product_id, region, internal, endpoint FROM price_low_boundary
  WHERE store=NEW.store AND product_id=NEW.product_id AND region=NEW.region
    AND left_at IN (NEW.observed_at, (
      SELECT r.observed_at FROM game_price_snapshot r
      WHERE r.store=NEW.store AND r.product_id=NEW.product_id AND r.region=NEW.region
        AND r.observed_at<NEW.observed_at ORDER BY r.observed_at DESC LIMIT 1
    ));
  -- Only the first later transition per mode can span this point.
  DELETE FROM price_currency_change
  WHERE store=NEW.store AND product_id=NEW.product_id AND region=NEW.region
    AND internal=0 AND observed_at=(
      SELECT observed_at FROM price_currency_change
      WHERE store=NEW.store AND product_id=NEW.product_id AND region=NEW.region
        AND internal=0 AND observed_at>NEW.observed_at ORDER BY observed_at LIMIT 1
    ) AND previous_at<=NEW.observed_at;
  DELETE FROM price_currency_change
  WHERE store=NEW.store AND product_id=NEW.product_id AND region=NEW.region
    AND internal=1 AND observed_at=(
      SELECT observed_at FROM price_currency_change
      WHERE store=NEW.store AND product_id=NEW.product_id AND region=NEW.region
        AND internal=1 AND observed_at>NEW.observed_at ORDER BY observed_at LIMIT 1
    ) AND previous_at<=NEW.observed_at;
  INSERT INTO price_currency_change SELECT * FROM price_currency_link
  WHERE store=NEW.store AND product_id=NEW.product_id AND region=NEW.region AND observed_at=NEW.observed_at;
  INSERT INTO price_currency_change SELECT * FROM price_currency_link
  WHERE store=NEW.store AND product_id=NEW.product_id AND region=NEW.region
    AND observed_at=coalesce((
      SELECT h.observed_at FROM price_low_observation h
      WHERE h.store=NEW.store AND h.product_id=NEW.product_id AND h.region=NEW.region
        AND h.observed_at=(
          SELECT r.observed_at FROM game_price_snapshot r
          WHERE r.store=NEW.store AND r.product_id=NEW.product_id AND r.region=NEW.region
            AND r.observed_at>NEW.observed_at ORDER BY r.observed_at ASC LIMIT 1
        )
        AND (price_currency_link.internal OR h.public)
    ), (
      SELECT e.observed_at FROM price_low_endpoint e
      WHERE e.store=NEW.store AND e.product_id=NEW.product_id AND e.region=NEW.region
        AND e.internal=price_currency_link.internal AND e.observed_at>NEW.observed_at
      ORDER BY e.observed_at ASC LIMIT 1
    ));
END;

CREATE TRIGGER price_currency_on_delete AFTER DELETE ON game_price_snapshot
BEGIN
  DELETE FROM price_low_endpoint
  WHERE store=OLD.store AND product_id=OLD.product_id AND region=OLD.region
    AND internal IN (0, 1) AND observed_at=OLD.observed_at;
  INSERT OR IGNORE INTO price_low_endpoint
  SELECT store, product_id, region, internal, endpoint FROM price_low_boundary
  WHERE store=OLD.store AND product_id=OLD.product_id AND region=OLD.region
    AND left_at IN (OLD.observed_at, (
      SELECT r.observed_at FROM game_price_snapshot r
      WHERE r.store=OLD.store AND r.product_id=OLD.product_id AND r.region=OLD.region
        AND r.observed_at<OLD.observed_at ORDER BY r.observed_at DESC LIMIT 1
    ));
  DELETE FROM price_currency_change
  WHERE store=OLD.store AND product_id=OLD.product_id AND region=OLD.region
    AND internal IN (0, 1) AND observed_at=OLD.observed_at;
  -- Only the first later transition per mode can span this point.
  DELETE FROM price_currency_change
  WHERE store=OLD.store AND product_id=OLD.product_id AND region=OLD.region
    AND internal=0 AND observed_at=(
      SELECT observed_at FROM price_currency_change
      WHERE store=OLD.store AND product_id=OLD.product_id AND region=OLD.region
        AND internal=0 AND observed_at>OLD.observed_at ORDER BY observed_at LIMIT 1
    ) AND previous_at<=OLD.observed_at;
  DELETE FROM price_currency_change
  WHERE store=OLD.store AND product_id=OLD.product_id AND region=OLD.region
    AND internal=1 AND observed_at=(
      SELECT observed_at FROM price_currency_change
      WHERE store=OLD.store AND product_id=OLD.product_id AND region=OLD.region
        AND internal=1 AND observed_at>OLD.observed_at ORDER BY observed_at LIMIT 1
    ) AND previous_at<=OLD.observed_at;
  INSERT INTO price_currency_change SELECT * FROM price_currency_link
  WHERE store=OLD.store AND product_id=OLD.product_id AND region=OLD.region
    AND observed_at=coalesce((
      SELECT h.observed_at FROM price_low_observation h
      WHERE h.store=OLD.store AND h.product_id=OLD.product_id AND h.region=OLD.region
        AND h.observed_at=(
          SELECT r.observed_at FROM game_price_snapshot r
          WHERE r.store=OLD.store AND r.product_id=OLD.product_id AND r.region=OLD.region
            AND r.observed_at>OLD.observed_at ORDER BY r.observed_at ASC LIMIT 1
        )
        AND (price_currency_link.internal OR h.public)
    ), (
      SELECT e.observed_at FROM price_low_endpoint e
      WHERE e.store=OLD.store AND e.product_id=OLD.product_id AND e.region=OLD.region
        AND e.internal=price_currency_link.internal AND e.observed_at>OLD.observed_at
      ORDER BY e.observed_at ASC LIMIT 1
    ));
END;
