-- The ship gate counts passes, not hours (pipeline §3a, 2026-12-03): a store's sweeps and
-- refreshes start after CANARY_GATE_RUNS (6) consecutive passing canary runs, run hourly while the
-- gate is closed. `streak_runs` counts the current streak's passes, at most one per UTC hour.
ALTER TABLE store_canary ADD COLUMN streak_runs INTEGER NOT NULL DEFAULT 0;

-- Streaks so far ran in 6 h slots with up to an hour of slack between passes: count whole 6 h
-- spans (rounding down), so the backfill never credits a pass that did not happen.
UPDATE store_canary
SET streak_runs = CAST((last_pass_at - streak_started_at) / 21600000 AS INTEGER) + 1
WHERE streak_started_at IS NOT NULL AND last_pass_at IS NOT NULL AND last_pass_at = last_run_at;

INSERT INTO schema_version (version) VALUES (16);
