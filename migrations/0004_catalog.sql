CREATE TABLE games (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  search_name TEXT NOT NULL COLLATE NOCASE,
  display_source TEXT NOT NULL CHECK (display_source IN ('steam', 'gog', 'igdb')),
  display_metadata TEXT CHECK (display_metadata IS NULL OR json_valid(display_metadata)),
  merged_into TEXT REFERENCES games(id) CHECK (merged_into <> id)
) STRICT;

CREATE INDEX games_name_search ON games(search_name, id) WHERE merged_into IS NULL;

CREATE TABLE game_slugs (
  slug TEXT PRIMARY KEY,
  game_id TEXT NOT NULL REFERENCES games(id)
) STRICT;

CREATE TABLE game_external_ids (
  provider TEXT NOT NULL CHECK (provider IN ('igdb', 'steam', 'gog', 'epic', 'xbox', 'psn', 'eshop')),
  external_id TEXT NOT NULL,
  game_id TEXT NOT NULL REFERENCES games(id),
  store_game_id TEXT REFERENCES games(id),
  PRIMARY KEY (provider, external_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX game_external_ids_game ON game_external_ids(game_id);

CREATE TABLE catalog_refresh (
  source TEXT PRIMARY KEY CHECK (source IN ('steam', 'gog', 'igdb')),
  cursor INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0,
  completed_at INTEGER,
  mapped_count INTEGER,
  failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
) STRICT;

INSERT INTO catalog_refresh (source) VALUES ('steam'), ('gog'), ('igdb');

CREATE TABLE catalog_refresh_lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner TEXT,
  expires_at INTEGER NOT NULL DEFAULT 0
) STRICT;

INSERT INTO catalog_refresh_lock (id) VALUES (1);

CREATE TABLE catalog_page_hashes (
  source TEXT NOT NULL CHECK (source IN ('steam', 'gog', 'igdb')),
  cursor INTEGER NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (source, cursor)
) STRICT, WITHOUT ROWID;

INSERT INTO schema_version (version) VALUES (4);
