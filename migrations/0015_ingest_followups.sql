-- Listing follow-up pages handed to a home-line collector (src/ingest.ts). A row lives from the
-- relay that planned the page until a relay of it is used; a page whose ticket expired unused, or
-- whose read was broken, blocked or deferred, is re-issued by a later `due` (bounded by `issues`).
CREATE TABLE ingest_followup (
  -- `${store}:${region}:${sweep}:${sweepAt}:${entry key}`: one row per page of one sweep.
  name TEXT PRIMARY KEY,
  store TEXT NOT NULL,
  -- { region, sweep, sweepAt, entry }: the job a fresh ticket is issued for.
  job TEXT NOT NULL,
  -- Expiry of the newest ticket issued for the page; re-issued only after it.
  expires_at INTEGER NOT NULL,
  issues INTEGER NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX ingest_followup_due ON ingest_followup(store, expires_at);

INSERT INTO schema_version (version) VALUES (15);
