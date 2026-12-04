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

CREATE INDEX price_history_candidate_price ON price_history_candidate (store, product_id, region, currency, final_minor);

-- Keep the backfill and its ongoing maintenance atomic.
CREATE TRIGGER price_history_candidate_on_snapshot AFTER INSERT ON game_price_snapshot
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
END;
