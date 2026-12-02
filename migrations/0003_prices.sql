-- Price engine (GAME-PRICE-CORE). Amounts are integers in ISO 4217 minor units of `currency`.
-- Times are Unix epoch milliseconds (UTC). Rows are written only when a price changes; how
-- recently a price was confirmed lives in price_check, one row per store, region and refresh unit.

-- Latest known state of each store product in each region.
CREATE TABLE price_current (
  store TEXT NOT NULL,
  product_id TEXT NOT NULL,
  region TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('priced', 'no_price', 'unavailable')),
  currency TEXT,
  initial_minor INTEGER CHECK (initial_minor >= 0),
  final_minor INTEGER CHECK (final_minor >= 0),
  discount_percent INTEGER CHECK (discount_percent BETWEEN 0 AND 100),
  -- When the current discount ends, where the store says.
  sale_ends_at INTEGER,
  -- Canonical text of the fields above; equal keys mean no change.
  state_key TEXT NOT NULL,
  -- When this state was first observed (the fetch that saw the change).
  changed_at INTEGER NOT NULL,
  source_route TEXT NOT NULL CHECK (source_route IN ('store_api', 'scrape', 'affiliate_feed')),
  fetch_step TEXT NOT NULL CHECK (fetch_step IN ('direct', 'home_proxy')),
  api_sellable INTEGER NOT NULL CHECK (api_sellable IN (0, 1)),
  -- R2 key of the raw store response this state was parsed from.
  source_ref TEXT NOT NULL,
  -- Kept on this row (written only with a change) so reads never scan lifetime history:
  -- when the product was first seen in this region, and its all-time low final price in
  -- low_currency with the start of the latest period at that price.
  first_seen_at INTEGER NOT NULL,
  low_currency TEXT,
  low_minor INTEGER CHECK (low_minor >= 0),
  low_since INTEGER,
  CHECK ((low_currency IS NULL) = (low_minor IS NULL) AND (low_minor IS NULL) = (low_since IS NULL)),
  -- A priced row has every amount; an unpriced row has none.
  CHECK (
    (status = 'priced' AND currency IS NOT NULL AND initial_minor IS NOT NULL AND final_minor IS NOT NULL
      AND discount_percent IS NOT NULL AND final_minor <= initial_minor)
    OR (status != 'priced' AND currency IS NULL AND initial_minor IS NULL AND final_minor IS NULL
      AND discount_percent IS NULL AND sale_ends_at IS NULL)
  ),
  PRIMARY KEY (store, product_id, region)
) STRICT, WITHOUT ROWID;

-- Every observed change, append-only. The row for (product, region) with the greatest
-- observed_at at or before time T is the state that was in effect at T.
CREATE TABLE game_price_snapshot (
  store TEXT NOT NULL,
  product_id TEXT NOT NULL,
  region TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('priced', 'no_price', 'unavailable')),
  currency TEXT,
  initial_minor INTEGER CHECK (initial_minor >= 0),
  final_minor INTEGER CHECK (final_minor >= 0),
  discount_percent INTEGER CHECK (discount_percent BETWEEN 0 AND 100),
  sale_ends_at INTEGER,
  state_key TEXT NOT NULL,
  source_route TEXT NOT NULL CHECK (source_route IN ('store_api', 'scrape', 'affiliate_feed')),
  fetch_step TEXT NOT NULL CHECK (fetch_step IN ('direct', 'home_proxy')),
  api_sellable INTEGER NOT NULL CHECK (api_sellable IN (0, 1)),
  source_ref TEXT NOT NULL,
  -- A priced row has every amount; an unpriced row has none.
  CHECK (
    (status = 'priced' AND currency IS NOT NULL AND initial_minor IS NOT NULL AND final_minor IS NOT NULL
      AND discount_percent IS NOT NULL AND final_minor <= initial_minor)
    OR (status != 'priced' AND currency IS NULL AND initial_minor IS NULL AND final_minor IS NULL
      AND discount_percent IS NULL AND sale_ends_at IS NULL)
  ),
  PRIMARY KEY (store, product_id, region, observed_at)
) STRICT, WITHOUT ROWID;

-- The last fetch of each refresh unit: drives "checked X ago" and stale detection.
-- check_key is `bucket:<n>` for batch adapters and the listing page key for listing adapters.
CREATE TABLE price_check (
  store TEXT NOT NULL,
  region TEXT NOT NULL,
  check_key TEXT NOT NULL,
  checked_at INTEGER NOT NULL,
  last_success_at INTEGER,
  -- SHA-256 of the last successful raw body; an identical body skips per-product comparison.
  body_hash TEXT,
  -- JSON object {product id: epoch ms}: when a successful read last validated each product of
  -- this unit. A product a later read rejects keeps its earlier time and ages from there; one no
  -- longer requested drops out. This is "checked X ago" without a write per product.
  confirmed TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(confirmed) AND json_type(confirmed) = 'object'),
  -- Number of products in `confirmed`, kept with each write so status never expands the maps.
  confirmed_count INTEGER NOT NULL DEFAULT 0 CHECK (confirmed_count >= 0),
  last_error TEXT,
  PRIMARY KEY (store, region, check_key)
) STRICT, WITHOUT ROWID;

-- Daily refresh counters, the source for calls/day and D1 writes/day.
CREATE TABLE price_refresh_day (
  day TEXT NOT NULL,
  store TEXT NOT NULL,
  region TEXT NOT NULL,
  store_calls INTEGER NOT NULL DEFAULT 0,
  products_checked INTEGER NOT NULL DEFAULT 0,
  unchanged_bodies INTEGER NOT NULL DEFAULT 0,
  changes INTEGER NOT NULL DEFAULT 0,
  rejected INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  -- rows_written reported by D1 for price_current and game_price_snapshot statements.
  price_rows_written INTEGER NOT NULL DEFAULT 0,
  -- rows_written reported by D1 for price_check statements.
  check_rows_written INTEGER NOT NULL DEFAULT 0,
  -- Upserts of this counter row (one row write each).
  bookkeeping_batches INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, store, region)
) STRICT, WITHOUT ROWID;

-- Per-store route health and block back-off. Written only when the state changes.
CREATE TABLE store_health (
  store TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('ok', 'blocked')),
  consecutive_blocks INTEGER NOT NULL DEFAULT 0,
  blocked_until INTEGER,
  last_signal TEXT,
  updated_at INTEGER NOT NULL
) STRICT;

-- Leases so a job (for example the daily top-list seed) is enqueued once per period.
CREATE TABLE job_lease (
  name TEXT PRIMARY KEY,
  leased_until INTEGER NOT NULL
) STRICT;

-- The one active top-list seed run per store. Each step claims the row by version, so a step
-- runs once even when its message is delivered twice; the scheduler resumes a stalled run.
CREATE TABLE seed_state (
  store TEXT PRIMARY KEY,
  run INTEGER NOT NULL,
  listing TEXT NOT NULL,
  start INTEGER NOT NULL CHECK (start >= 0),
  version INTEGER NOT NULL CHECK (version >= 0),
  done INTEGER NOT NULL CHECK (done IN (0, 1)),
  updated_at INTEGER NOT NULL
) STRICT;

INSERT INTO schema_version (version) VALUES (3);
