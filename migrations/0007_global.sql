-- Global popularity: our own sampling of Steam current players, Steam charts and IGDB popularity.
-- Raw player counts and IGDB values are display-only (never sold); ranks and trend scores derived
-- from them are ours. See src/global/.

-- Steam apps we sample. An app enters when a sample shows players or a Steam chart lists it.
-- No secondary index on due_at: the slot planner reads the whole table, which is cheaper than an
-- index entry rewritten on every sample.
CREATE TABLE global_app (
  appid INTEGER PRIMARY KEY CHECK (appid > 0),
  -- 1: top 1,000 every 30 min; 2: next 1,000 hourly; 3: everything else daily.
  tier INTEGER NOT NULL DEFAULT 3 CHECK (tier IN (1, 2, 3)),
  players INTEGER NOT NULL DEFAULT 0 CHECK (players >= 0),
  sampled_at INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER NOT NULL DEFAULT 0,
  -- JSON [[epoch minute, players], ...] for samples inside the last 24 h.
  recent TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(recent) AND json_type(recent) = 'array'),
  peak_24h INTEGER NOT NULL DEFAULT 0 CHECK (peak_24h >= 0),
  -- The UTC day of the latest sample and its running peak; flushed to global_app_day on rollover.
  day TEXT NOT NULL DEFAULT '',
  day_peak INTEGER NOT NULL DEFAULT 0 CHECK (day_peak >= 0),
  failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0)
) STRICT;

-- Rank order. Rewritten only when peak_24h changes.
CREATE INDEX global_app_rank ON global_app(peak_24h DESC, appid);

-- One row per app per completed UTC day: the day's peak sampled players.
CREATE TABLE global_app_day (
  appid INTEGER NOT NULL,
  day TEXT NOT NULL,
  peak INTEGER NOT NULL CHECK (peak >= 0),
  PRIMARY KEY (appid, day)
) STRICT, WITHOUT ROWID;

-- Daily snapshot of our top ranks, for rank change.
CREATE TABLE global_rank_day (
  day TEXT NOT NULL,
  appid INTEGER NOT NULL,
  rank INTEGER NOT NULL CHECK (rank > 0),
  PRIMARY KEY (day, appid)
) STRICT, WITHOUT ROWID;

-- Official Steam chart positions, read at most once a day. Facts only: no counts, names or art.
CREATE TABLE global_chart (
  chart TEXT NOT NULL CHECK (chart IN ('steam-most-played', 'steam-top-sellers')),
  period TEXT NOT NULL,
  rank INTEGER NOT NULL CHECK (rank > 0),
  appid INTEGER NOT NULL CHECK (appid > 0),
  last_week_rank INTEGER,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (chart, period, rank)
) STRICT, WITHOUT ROWID;

CREATE INDEX global_chart_app ON global_chart(appid, period);

-- IGDB popularity primitives (top entries per type). Display-only until IGDB agrees in writing.
CREATE TABLE global_igdb_popularity (
  igdb_id INTEGER NOT NULL,
  popularity_type INTEGER NOT NULL,
  value REAL NOT NULL,
  rank INTEGER NOT NULL CHECK (rank > 0),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (igdb_id, popularity_type)
) STRICT, WITHOUT ROWID;

-- Catalog sweep that discovers Steam apps with players. Cursor is the last external_id checked.
CREATE TABLE global_sweep (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cursor TEXT NOT NULL DEFAULT '',
  cycles INTEGER NOT NULL DEFAULT 0
) STRICT;

INSERT INTO global_sweep (id) VALUES (1);

-- Sample chunks claimed for a run. The claim and the call reservation commit together, keyed by
-- a per-delivery token, so a redelivered chunk never calls Steam again.
CREATE TABLE global_chunk (
  slot INTEGER NOT NULL,
  chunk INTEGER NOT NULL CHECK (chunk >= 0),
  token TEXT NOT NULL,
  PRIMARY KEY (slot, chunk)
) STRICT, WITHOUT ROWID;

-- Daily counters: the source for Steam calls/day and D1 rows written/day.
CREATE TABLE global_day (
  day TEXT PRIMARY KEY,
  -- Steam player calls the slot planners reserved; the budget counts the larger of this and calls.
  planned INTEGER NOT NULL DEFAULT 0,
  steam_calls INTEGER NOT NULL DEFAULT 0,
  sampled INTEGER NOT NULL DEFAULT 0,
  no_stats INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  discovered INTEGER NOT NULL DEFAULT 0,
  chart_calls INTEGER NOT NULL DEFAULT 0,
  igdb_calls INTEGER NOT NULL DEFAULT 0,
  -- rows_written reported by D1 for every global statement, this counter row included.
  rows_written INTEGER NOT NULL DEFAULT 0
) STRICT;

INSERT INTO schema_version (version) VALUES (7);
