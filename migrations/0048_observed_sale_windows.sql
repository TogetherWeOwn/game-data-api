-- Observed store-wide sale windows (src/prices/observed-sale.ts). Kept apart from
-- price_sale_event, which stays the Steamworks calendar behind the Starter calendar and sale lows.

-- Every half hour, the discounted share of each canary store's priced products in its default
-- region. Kept 8 days: the 7-day baseline plus a day of slack.
CREATE TABLE store_discount_sample (
  store TEXT NOT NULL,
  sampled_at INTEGER NOT NULL,
  priced INTEGER NOT NULL CHECK (priced > 0),
  discounted INTEGER NOT NULL CHECK (discounted BETWEEN 0 AND priced),
  -- Above the baseline by the opening threshold.
  elevated INTEGER NOT NULL CHECK (elevated IN (0, 1)),
  -- Taken while a window was open; such samples never feed the baseline.
  in_window INTEGER NOT NULL CHECK (in_window IN (0, 1)),
  PRIMARY KEY (store, sampled_at)
) STRICT, WITHOUT ROWID;

CREATE TABLE store_observed_sale (
  store TEXT NOT NULL,
  opened_at INTEGER NOT NULL,
  closed_at INTEGER,
  baseline_share REAL NOT NULL CHECK (baseline_share BETWEEN 0 AND 1),
  opened_share REAL NOT NULL CHECK (opened_share BETWEEN 0 AND 1),
  closed_share REAL CHECK (closed_share BETWEEN 0 AND 1),
  CHECK ((closed_at IS NULL) = (closed_share IS NULL)),
  PRIMARY KEY (store, opened_at)
) STRICT, WITHOUT ROWID;

-- At most one open window per store.
CREATE UNIQUE INDEX store_observed_sale_open ON store_observed_sale(store) WHERE closed_at IS NULL;

INSERT INTO schema_version (version) VALUES (48);
