-- Listing follow-up pages handed to a home-line collector (src/ingest.ts, src/prices/followups.ts).
-- A row is written with the dispatch claim of the read that planned the page and is settled when a
-- read of the page is used; a page whose ticket expired unused, or whose read was broken, blocked
-- or deferred, is re-issued by a later `due` (bounded by `issues`). Rows are deleted after 24 h.
CREATE TABLE ingest_followup (
  -- `${store}:${region}:${sweep}:${sweepAt}:${entry key}`: one row per page of one sweep.
  name TEXT PRIMARY KEY,
  store TEXT NOT NULL,
  -- { region, sweep, sweepAt, entry }: the job a fresh ticket is issued for.
  job TEXT NOT NULL,
  -- Expiry of the newest ticket issued for the page; re-issued only after it.
  expires_at INTEGER NOT NULL,
  -- Tickets issued for the page in this sweep: by every parent that planned it, and re-issues.
  issues INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  -- When a read of the page was used: never issued again in this sweep, even when re-planned.
  settled_at INTEGER
) STRICT;
CREATE INDEX ingest_followup_due ON ingest_followup(store, expires_at);

INSERT INTO schema_version (version) VALUES (15);
