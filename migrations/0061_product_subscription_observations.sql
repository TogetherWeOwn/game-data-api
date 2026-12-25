CREATE TABLE product_subscription_observation (
  store TEXT NOT NULL,
  region TEXT NOT NULL,
  product_id TEXT NOT NULL,
  subscription TEXT NOT NULL,
  first_observed_at INTEGER NOT NULL,
  last_observed_at INTEGER NOT NULL CHECK (last_observed_at >= first_observed_at),
  PRIMARY KEY (store, region, product_id, subscription)
) STRICT, WITHOUT ROWID;

ALTER TABLE price_refresh_day ADD COLUMN observation_rows_written INTEGER NOT NULL DEFAULT 0;
