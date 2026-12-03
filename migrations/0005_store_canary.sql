-- Live route canary per store (pipeline §3a). A store with a canary runs no sweeps or refreshes
-- until its canary has passed in consecutive 6 h slots for 24 h (`enabled_at`). Times are slot
-- starts. A failed or missed slot resets the streak; blocks go through store_health back-off.
CREATE TABLE store_canary (
  store TEXT NOT NULL PRIMARY KEY,
  -- Slot start of the first pass in the current unbroken run of passes; NULL after a failure.
  streak_started_at INTEGER,
  last_run_at INTEGER NOT NULL,
  last_pass_at INTEGER,
  last_failure TEXT,
  runs INTEGER NOT NULL DEFAULT 0,
  passes INTEGER NOT NULL DEFAULT 0,
  -- When the 24 h gate opened. Never cleared automatically.
  enabled_at INTEGER
) STRICT;

-- Store URL slugs for stores whose product pages are addressed by slug, not id (GOG, Epic).
-- Upserted from listing reads; a row changes only when the store's slug does.
CREATE TABLE store_product_slug (
  store TEXT NOT NULL,
  product_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  -- Fetch time of the read that set the slug: only newer reads may change it.
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (store, product_id)
) STRICT, WITHOUT ROWID;

-- Follow-up work of one listing read (its `next` pages and product detail reads), written before
-- the read's prices commit and marked sent once dispatched, so a failed queue send is retried by
-- the redelivered read instead of being lost. Rows older than two days are deleted by the scheduler.
CREATE TABLE listing_dispatch (
  name TEXT NOT NULL PRIMARY KEY,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  sent_at INTEGER
) STRICT;

INSERT INTO schema_version (version) VALUES (5);
