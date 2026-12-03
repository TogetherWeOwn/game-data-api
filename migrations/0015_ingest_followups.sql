-- Pages handed to a home-line collector (src/ingest.ts, src/prices/followups.ts): every sweep start
-- and every listing follow-up. A start's row is written when a `due` hands it out, a follow-up's
-- with the dispatch claim of the read that planned it; a row is settled when a read of its page is
-- used. A page whose ticket expired unused, or whose read was broken, blocked or deferred, is
-- re-issued by a later `due` (bounded by `issues` and age) until a newer sweep of its kind starts.
CREATE TABLE ingest_followup (
  -- `${store}:${region}:${sweep}:${sweep_at}:${entry key}`: one row per page of one sweep.
  name TEXT PRIMARY KEY,
  store TEXT NOT NULL,
  region TEXT NOT NULL,
  sweep TEXT NOT NULL,
  sweep_at INTEGER NOT NULL,
  -- { region, sweep, sweepAt, entry, first? }: the job a fresh ticket is issued for.
  job TEXT NOT NULL,
  -- Expiry of the newest ticket issued for the page; re-issued only after it.
  expires_at INTEGER NOT NULL,
  -- Tickets issued for the page in its sweep: by every parent that planned it, and re-issues.
  issues INTEGER NOT NULL,
  -- When a read of the page was used: never issued again in its sweep, even when re-planned.
  settled_at INTEGER
) STRICT;
-- `due`: unsettled rows past their ticket's expiry (re-issue, give up), settled rows by age.
CREATE INDEX ingest_followup_due ON ingest_followup(store, settled_at, expires_at);
-- A newer sweep of the same region and kind ends the older ones.
CREATE INDEX ingest_followup_sweep ON ingest_followup(store, region, sweep, sweep_at);

INSERT INTO schema_version (version) VALUES (15);
