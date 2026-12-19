-- The held drops recovery passes released, one row per drop, written in the same batch as the release. A pass that
-- is rerun, overlaps another, or lost its answer re-derives the same drop id and inserts nothing it released before,
-- so a released drop, pending or already drained, is never queued twice.
CREATE TABLE price_alert_release (
  id TEXT PRIMARY KEY,
  released_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
