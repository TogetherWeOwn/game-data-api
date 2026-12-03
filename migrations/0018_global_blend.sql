-- Global blend: our own score per game from Steam sampling and IGDB popularity ranks, plus Twitch
-- live viewers for internal display. See src/global/blend.ts and src/global/twitch.ts.

-- One snapshot of our blended top list per hour, kept 8 days for 24 h and 7 d changes. A subject is
-- a catalog game ('game:<uuid>') or, for a Steam app with no catalog mapping, 'steam:<appid>'.
CREATE TABLE global_blend (
  at INTEGER NOT NULL,
  rank INTEGER NOT NULL CHECK (rank > 0),
  subject TEXT NOT NULL,
  game_id TEXT,
  steam_appid INTEGER,
  score REAL NOT NULL CHECK (score >= 0 AND score <= 100),
  PRIMARY KEY (at, rank)
) STRICT, WITHOUT ROWID;

-- Unique, so the 24 h and 7 d joins are point lookups (one row each) rather than snapshot scans.
CREATE UNIQUE INDEX global_blend_subject ON global_blend(subject, at);

-- Twitch's top categories with live viewers summed over the top live streams. Display only: Twitch
-- data and insights derived from it are never sold and never enter the blend. Latest read only.
CREATE TABLE global_twitch (
  twitch_game_id TEXT PRIMARY KEY,
  igdb_id INTEGER,
  rank INTEGER NOT NULL CHECK (rank > 0),
  viewers INTEGER NOT NULL CHECK (viewers >= 0),
  channels INTEGER NOT NULL CHECK (channels >= 0),
  updated_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

CREATE INDEX global_twitch_igdb ON global_twitch(igdb_id);

ALTER TABLE global_day ADD COLUMN twitch_calls INTEGER NOT NULL DEFAULT 0;

INSERT INTO schema_version (version) VALUES (18);
