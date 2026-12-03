-- Live route canary per listing store (pipeline §3a). A store's sweeps start only once its canary
-- has passed continuously for 24 h (`enabled_at`); later failures alert and reset the streak, while
-- blocks keep going through store_health back-off.
CREATE TABLE store_canary (
  store TEXT PRIMARY KEY,
  -- First pass of the current unbroken run of passes; NULL after a failure.
  streak_started_at INTEGER,
  last_run_at INTEGER NOT NULL,
  last_pass_at INTEGER,
  last_failure TEXT,
  runs INTEGER NOT NULL DEFAULT 0,
  passes INTEGER NOT NULL DEFAULT 0,
  -- When the 24 h gate opened. Never cleared automatically.
  enabled_at INTEGER
);

-- Store URL slugs for stores whose product pages are addressed by slug, not id (GOG). Written by
-- listing reads only for products whose price state changed, so rows change only with the store.
CREATE TABLE store_product_slug (
  store TEXT NOT NULL,
  product_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  PRIMARY KEY (store, product_id)
) STRICT, WITHOUT ROWID;

INSERT INTO schema_version (version) VALUES (5);
