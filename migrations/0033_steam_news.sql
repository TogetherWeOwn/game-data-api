-- Official Steam news admission and poll health. All times are UTC epoch ms.
CREATE TABLE steam_news_cohort (
  appid INTEGER PRIMARY KEY CHECK (appid > 0)
) STRICT;

CREATE TABLE steam_news_sources (
  appid INTEGER PRIMARY KEY CHECK (appid > 0),
  slot INTEGER NOT NULL DEFAULT 0,
  lease TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0,
  api_due_at INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  first_success INTEGER,
  last_success INTEGER,
  etag TEXT,
  last_modified TEXT,
  full_at INTEGER NOT NULL DEFAULT 0,
  rights TEXT NOT NULL DEFAULT 'clear' CHECK (rights IN ('clear', 'reserved', 'unresolved'))
) STRICT;

CREATE TABLE steam_news_items (
  appid INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  game_id TEXT NOT NULL REFERENCES games(id) ON UPDATE CASCADE ON DELETE CASCADE,
  published_at INTEGER NOT NULL,
  first_seen_at INTEGER NOT NULL,
  natural INTEGER NOT NULL CHECK (natural IN (0, 1)),
  title TEXT NOT NULL,
  title_key TEXT NOT NULL,
  source_url TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('patch', 'hotfix', 'event', 'news')),
  facts_kind TEXT NOT NULL CHECK (facts_kind IN ('patch', 'hotfix', 'event', 'news')),
  model_kind TEXT CHECK (model_kind IN ('patch', 'hotfix', 'event', 'news')),
  api_patch INTEGER NOT NULL CHECK (api_patch IN (0, 1)),
  version TEXT,
  build TEXT,
  changed_value TEXT CHECK (changed_value IS NULL OR json_valid(changed_value)),
  summary TEXT CHECK (summary IS NULL OR length(summary) <= 300),
  body_hash TEXT CHECK (body_hash IS NULL OR length(body_hash) = 64),
  rights TEXT NOT NULL CHECK (rights IN ('clear', 'reserved', 'unresolved')),
  CHECK (rights = 'clear' OR (body_hash IS NULL AND summary IS NULL AND changed_value IS NULL AND model_kind IS NULL)),
  PRIMARY KEY (appid, event_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX steam_news_items_by_game ON steam_news_items (game_id, published_at DESC, event_id DESC);
CREATE INDEX steam_news_items_by_title ON steam_news_items (appid, published_at, title_key);

CREATE TABLE steam_news_aliases (
  appid INTEGER NOT NULL,
  api_gid TEXT NOT NULL,
  event_id TEXT NOT NULL,
  PRIMARY KEY (appid, api_gid),
  FOREIGN KEY (appid, event_id) REFERENCES steam_news_items(appid, event_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE steam_news_polls (
  slot INTEGER NOT NULL,
  appid INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  rss_status INTEGER,
  api_status INTEGER,
  rejected INTEGER NOT NULL,
  unconfirmed INTEGER NOT NULL,
  rights TEXT NOT NULL CHECK (rights IN ('clear', 'reserved', 'unresolved')),
  accepted INTEGER NOT NULL,
  item_writes INTEGER NOT NULL,
  PRIMARY KEY (slot, appid)
) STRICT, WITHOUT ROWID;

-- Source-wide upstream back-off and daily model quota across queue deliveries.
CREATE TABLE steam_news_controls (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

INSERT INTO schema_version (version) VALUES (33);
