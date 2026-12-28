-- Store sales an operator enters by hand (docs/stores.md, "Operator windows"). A store's canary runs hourly from
-- starts_at until ends_at. Kept apart from price_sale_event, the Steamworks calendar behind the public
-- calendar and sale lows. Times are UTC milliseconds.
CREATE TABLE store_sale_window (
  store TEXT NOT NULL,
  -- The lower bound refuses a time entered in seconds.
  starts_at INTEGER NOT NULL CHECK (starts_at >= 1000000000000),
  -- At most 28 days, like an observed window, so a mistyped end cannot keep a store hourly for months.
  ends_at INTEGER NOT NULL CHECK (ends_at > starts_at AND ends_at - starts_at <= 28 * 86400000),
  PRIMARY KEY (store, starts_at)
) STRICT, WITHOUT ROWID;
