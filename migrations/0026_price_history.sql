-- A sale window is [starts_at, ends_at). Register new windows alongside the refresh calendar.
CREATE TABLE price_sale_event (
  id TEXT PRIMARY KEY,
  store TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL CHECK (ends_at > starts_at),
  UNIQUE (store, starts_at)
) STRICT, WITHOUT ROWID;

INSERT INTO price_sale_event (id, store, starts_at, ends_at) VALUES
  ('steam-winter-2026', 'steam', unixepoch('2026-12-17T18:00:00Z') * 1000, unixepoch('2027-01-04T18:00:00Z') * 1000),
  ('steam-spring-2027', 'steam', unixepoch('2027-03-18T17:00:00Z') * 1000, unixepoch('2027-03-25T17:00:00Z') * 1000),
  ('steam-summer-2027', 'steam', unixepoch('2027-06-24T17:00:00Z') * 1000, unixepoch('2027-07-08T17:00:00Z') * 1000);

CREATE INDEX game_price_snapshot_public_history ON game_price_snapshot (store, product_id, region, observed_at)
  WHERE api_sellable = 1 AND source_route != 'affiliate_feed';

-- One minimum per currency for all history and for each named event with a discounted observation.
CREATE TABLE price_history_minimum (
  store TEXT NOT NULL,
  product_id TEXT NOT NULL,
  region TEXT NOT NULL,
  scope TEXT NOT NULL,
  currency TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  final_minor INTEGER NOT NULL,
  PRIMARY KEY (store, product_id, region, scope, currency)
) STRICT, WITHOUT ROWID;

-- A candidate survives only while every later observation is more expensive. Ordered by time,
-- surviving prices strictly increase, so the first candidate in a rolling window is its minimum.
CREATE TABLE price_history_candidate (
  store TEXT NOT NULL,
  product_id TEXT NOT NULL,
  region TEXT NOT NULL,
  currency TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  final_minor INTEGER NOT NULL,
  PRIMARY KEY (store, product_id, region, currency, observed_at)
) STRICT, WITHOUT ROWID;

INSERT INTO price_history_candidate
SELECT store, product_id, region, currency, observed_at, final_minor
FROM (
  SELECT store, product_id, region, currency, observed_at, final_minor,
    MIN(final_minor) OVER (
      PARTITION BY store, product_id, region, currency
      ORDER BY observed_at DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
    ) AS later_minimum
  FROM game_price_snapshot
  WHERE status = 'priced' AND api_sellable = 1 AND source_route != 'affiliate_feed'
)
WHERE later_minimum IS NULL OR final_minor < later_minimum;

-- The first surviving observation is the all-time minimum, with ties going to the latest observation.
INSERT INTO price_history_minimum
SELECT c.store, c.product_id, c.region, 'all-time', c.currency, c.observed_at, c.final_minor
FROM price_history_candidate c
JOIN (
  SELECT store, product_id, region, currency, MIN(observed_at) AS observed_at
  FROM price_history_candidate GROUP BY store, product_id, region, currency
) first USING (store, product_id, region, currency, observed_at);

-- The initial events are upcoming. Also handle stores with observations already inside a seeded window.
INSERT INTO price_history_minimum
SELECT store, product_id, region, event, currency, observed_at, final_minor
FROM (
  SELECT s.store, s.product_id, s.region, e.id AS event, s.currency, s.observed_at, s.final_minor,
    ROW_NUMBER() OVER (PARTITION BY s.store, s.product_id, s.region, e.id, s.currency
      ORDER BY s.final_minor, s.observed_at DESC) AS position
  FROM price_sale_event e
  CROSS JOIN game_price_snapshot s
  WHERE e.starts_at <= unixepoch('now') * 1000
    AND s.store = e.store AND s.observed_at >= e.starts_at AND s.observed_at < e.ends_at
    AND s.status = 'priced' AND s.final_minor < s.initial_minor AND s.api_sellable = 1 AND s.source_route != 'affiliate_feed'
)
WHERE position = 1;

CREATE INDEX price_history_candidate_price ON price_history_candidate (store, product_id, region, currency, final_minor);

-- This runs in the snapshot transaction, including during Worker upgrades and rollbacks.
CREATE TRIGGER price_history_on_snapshot AFTER INSERT ON game_price_snapshot
WHEN NEW.status = 'priced' AND NEW.api_sellable = 1 AND NEW.source_route != 'affiliate_feed'
BEGIN
  DELETE FROM price_history_candidate
  WHERE store = NEW.store AND product_id = NEW.product_id AND region = NEW.region AND currency = NEW.currency
    AND final_minor >= NEW.final_minor AND observed_at < NEW.observed_at;

  INSERT INTO price_history_candidate
  SELECT NEW.store, NEW.product_id, NEW.region, NEW.currency, NEW.observed_at, NEW.final_minor
  WHERE NEW.final_minor < COALESCE((
    SELECT final_minor FROM price_history_candidate
    WHERE store = NEW.store AND product_id = NEW.product_id AND region = NEW.region AND currency = NEW.currency
      AND observed_at > NEW.observed_at
    ORDER BY observed_at LIMIT 1
  ), 9223372036854775807)
  ON CONFLICT DO NOTHING;

  INSERT INTO price_history_minimum (store, product_id, region, scope, currency, observed_at, final_minor)
  SELECT NEW.store, NEW.product_id, NEW.region, scope, NEW.currency, NEW.observed_at, NEW.final_minor
  FROM (
    SELECT 'all-time' AS scope
    UNION ALL
    SELECT id FROM price_sale_event
    WHERE store = NEW.store AND starts_at <= NEW.observed_at AND NEW.observed_at < ends_at
      AND NEW.final_minor < NEW.initial_minor
  ) WHERE TRUE
  ON CONFLICT (store, product_id, region, scope, currency) DO UPDATE SET
    final_minor = excluded.final_minor, observed_at = excluded.observed_at
  WHERE excluded.final_minor < price_history_minimum.final_minor
    OR (excluded.final_minor = price_history_minimum.final_minor AND excluded.observed_at > price_history_minimum.observed_at);
END;

INSERT INTO schema_version (version) VALUES (26);
