-- Temporary capture for the late-readings rollout. Each committed price reading is kept in commit order
-- (seq), in the same batch as its prices, so a faulty activation can be rebuilt from a known-good start.
-- Public readings keep their parsed public offers and replay options; the raw body stays in the R2
-- archive at source_ref. Restricted and affiliate readings keep only their check, time and body hash.
-- A later contract migration drops the table once the rollout is verified.
CREATE TABLE price_input_capture (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  store TEXT NOT NULL,
  region TEXT NOT NULL,
  check_key TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  body_hash TEXT NOT NULL,
  part INTEGER NOT NULL,
  reading TEXT NOT NULL,
  UNIQUE (store, region, check_key, fetched_at, body_hash, part)
);
