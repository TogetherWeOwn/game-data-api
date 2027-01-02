-- Exact child keys for the accepted sweep, including plans from partial first pages.
-- A NULL listing_last means the plan did not establish complete coverage.
ALTER TABLE price_check ADD COLUMN listing_children TEXT;

-- Keep at most one confirmation map per retired page, outside active region health.
CREATE TABLE retired_listing_check (
  store TEXT NOT NULL,
  region TEXT NOT NULL,
  check_key TEXT NOT NULL,
  retired_sweep_at INTEGER NOT NULL,
  last_success_at INTEGER,
  confirmed TEXT NOT NULL,
  source_route TEXT,
  api_sellable INTEGER,
  PRIMARY KEY (store, region, check_key)
) STRICT, WITHOUT ROWID;

CREATE VIEW listing_confirmations AS
  SELECT store, region, check_key, last_success_at, confirmed, source_route, api_sellable FROM price_check
  UNION ALL
  SELECT store, region, check_key, last_success_at, confirmed, source_route, api_sellable FROM retired_listing_check
  WHERE NOT EXISTS (
    SELECT 1 FROM price_check AS active
    WHERE active.store = retired_listing_check.store
      AND active.region = retired_listing_check.region
      AND active.check_key = retired_listing_check.check_key
  );
