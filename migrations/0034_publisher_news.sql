-- One poll state per pinned feed. No raw feed or article data is retained.
CREATE TABLE publisher_news_sources (
  source TEXT PRIMARY KEY,
  lease TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  last_checked_at INTEGER,
  last_success INTEGER,
  next_at INTEGER NOT NULL DEFAULT 0,
  status INTEGER,
  failures INTEGER NOT NULL DEFAULT 0,
  accepted INTEGER NOT NULL DEFAULT 0,
  rejected INTEGER NOT NULL DEFAULT 0,
  duplicates INTEGER NOT NULL DEFAULT 0,
  etag TEXT,
  last_modified TEXT,
  rights TEXT NOT NULL DEFAULT 'clear' CHECK (rights IN ('clear','reserved','unresolved'))
) STRICT, WITHOUT ROWID;

CREATE TABLE publisher_news_items (
  source TEXT NOT NULL,
  source_url TEXT NOT NULL,
  game_id TEXT NOT NULL REFERENCES games(id) ON UPDATE CASCADE ON DELETE CASCADE,
  title TEXT NOT NULL,
  title_key TEXT NOT NULL,
  published_at INTEGER NOT NULL,
  first_seen_at INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('patch','hotfix','event','news')),
  facts_kind TEXT NOT NULL CHECK (facts_kind IN ('patch','hotfix','event','news')),
  version TEXT,
  build TEXT,
  changed_value TEXT CHECK (changed_value IS NULL OR json_valid(changed_value)),
  summary TEXT CHECK (summary IS NULL OR length(summary) <= 300),
  body_hash TEXT CHECK (body_hash IS NULL OR length(body_hash) = 64),
  model_kind TEXT CHECK (model_kind IS NULL),
  rights TEXT NOT NULL CHECK (rights IN ('clear','reserved','unresolved')),
  CHECK (rights = 'clear' OR (body_hash IS NULL AND summary IS NULL AND changed_value IS NULL)),
  PRIMARY KEY (source, source_url)
) STRICT, WITHOUT ROWID;
CREATE INDEX publisher_news_by_game ON publisher_news_items(game_id, published_at DESC, source_url DESC);

CREATE TABLE publisher_news_steam_aliases (
  source TEXT NOT NULL,
  source_url TEXT NOT NULL,
  appid INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  PRIMARY KEY (source, source_url)
) STRICT, WITHOUT ROWID;
CREATE INDEX publisher_news_aliases_by_steam ON publisher_news_steam_aliases(appid, event_id);

-- A likely match stays suppressed through either source's later removal. A
-- hold carries only the publisher URL and cannot cascade a takedown to Steam.
CREATE TABLE publisher_news_steam_holds (
  source TEXT NOT NULL,
  source_url TEXT NOT NULL,
  PRIMARY KEY (source, source_url)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER publisher_news_hold_content AFTER INSERT ON publisher_news_steam_holds
BEGIN
  DELETE FROM publisher_news_items WHERE source = NEW.source AND source_url = NEW.source_url;
END;

CREATE TABLE publisher_news_tombstones (
  source TEXT NOT NULL,
  source_url TEXT NOT NULL,
  visible INTEGER NOT NULL DEFAULT 0 CHECK (visible IN (0, 1)),
  PRIMARY KEY (source, source_url)
) STRICT, WITHOUT ROWID;

CREATE TABLE publisher_news_takedowns (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  source_url TEXT NOT NULL,
  assigned_to TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL,
  escalate_at INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL,
  escalated_at INTEGER,
  completed_at INTEGER,
  completed_by TEXT,
  verification_ref TEXT,
  CHECK (received_at <= recorded_at AND received_at < escalate_at AND escalate_at < deadline_at),
  CHECK ((completed_at IS NULL AND completed_by IS NULL AND verification_ref IS NULL)
      OR (completed_at >= recorded_at AND completed_by IS NOT NULL AND verification_ref IS NOT NULL))
) STRICT, WITHOUT ROWID;
CREATE INDEX publisher_news_takedowns_due ON publisher_news_takedowns(escalate_at)
  WHERE completed_at IS NULL AND escalated_at IS NULL;
CREATE INDEX publisher_news_takedowns_open ON publisher_news_takedowns(deadline_at, id) WHERE completed_at IS NULL;

CREATE TRIGGER publisher_news_complete_takedown AFTER UPDATE OF completed_at ON publisher_news_takedowns
WHEN OLD.completed_at IS NULL AND NEW.completed_at IS NOT NULL
BEGIN
  INSERT INTO publisher_news_tombstones (source, source_url, visible)
    VALUES (NEW.source, NEW.source_url, EXISTS (SELECT 1 FROM publisher_news_items
      WHERE source = NEW.source AND source_url = NEW.source_url))
    ON CONFLICT(source, source_url) DO NOTHING;
END;

CREATE TRIGGER publisher_news_remove_content AFTER INSERT ON publisher_news_tombstones
BEGIN
  DELETE FROM publisher_news_items WHERE source = NEW.source AND source_url = NEW.source_url;
  INSERT INTO steam_news_tombstones (appid, event_id, source_url)
    SELECT appid, event_id, 'https://store.steampowered.com/news/app/' || appid || '/view/' || event_id
    FROM publisher_news_steam_aliases WHERE source = NEW.source AND source_url = NEW.source_url
    ON CONFLICT(appid, event_id) DO NOTHING;
END;

CREATE TRIGGER publisher_news_follow_steam_tombstone AFTER INSERT ON steam_news_tombstones
BEGIN
  INSERT INTO publisher_news_tombstones (source, source_url)
    SELECT source, source_url FROM publisher_news_steam_aliases WHERE appid = NEW.appid AND event_id = NEW.event_id
    ON CONFLICT(source, source_url) DO NOTHING;
END;

CREATE TRIGGER publisher_news_follow_existing_tombstones AFTER INSERT ON publisher_news_steam_aliases
BEGIN
  INSERT INTO publisher_news_tombstones (source, source_url)
    SELECT NEW.source, NEW.source_url FROM steam_news_tombstones WHERE appid = NEW.appid AND event_id = NEW.event_id
    ON CONFLICT(source, source_url) DO NOTHING;
  INSERT INTO steam_news_tombstones (appid, event_id, source_url)
    SELECT NEW.appid, NEW.event_id, 'https://store.steampowered.com/news/app/' || NEW.appid || '/view/' || NEW.event_id
    FROM publisher_news_tombstones WHERE source = NEW.source AND source_url = NEW.source_url
    ON CONFLICT(appid, event_id) DO NOTHING;
  UPDATE steam_news_items SET rights = 'reserved', summary = NULL, body_hash = NULL,
    changed_value = NULL, model_kind = NULL, kind = facts_kind
    WHERE appid = NEW.appid AND event_id = NEW.event_id AND rights <> 'reserved'
      AND EXISTS (SELECT 1 FROM publisher_news_items
        WHERE source = NEW.source AND source_url = NEW.source_url AND rights = 'reserved');
  DELETE FROM publisher_news_items WHERE source = NEW.source AND source_url = NEW.source_url;
END;

-- Limit the walk to the new Steam row's catalog family. Main history reads
-- apply the same bound of 32 catalog merges in either direction.
CREATE TRIGGER publisher_news_match_new_steam AFTER INSERT ON steam_news_items
WHEN NEW.source_url = 'https://store.steampowered.com/news/app/' || NEW.appid || '/view/' || NEW.event_id
  AND EXISTS (SELECT 1 FROM publisher_news_items)
BEGIN
  INSERT INTO publisher_news_steam_aliases (source, source_url, appid, event_id)
    SELECT source, source_url, NEW.appid, NEW.event_id FROM publisher_news_items
    WHERE published_at = NEW.published_at AND title_key = NEW.title_key AND game_id IN (
      WITH RECURSIVE chain(id, hops) AS (
        SELECT NEW.game_id, 0
        UNION ALL SELECT g.merged_into, chain.hops + 1 FROM chain JOIN games g ON g.id = chain.id
        WHERE g.merged_into IS NOT NULL AND chain.hops < 32
      ), members(id, hops) AS (
        SELECT chain.id, 0 FROM chain JOIN games g ON g.id = chain.id WHERE g.merged_into IS NULL
        UNION ALL SELECT g.id, members.hops + 1 FROM members JOIN games g ON g.merged_into = members.id WHERE members.hops < 32
      ) SELECT id FROM members
    )
    ON CONFLICT(source, source_url) DO NOTHING;
  INSERT INTO publisher_news_steam_holds (source, source_url)
    SELECT source, source_url FROM publisher_news_items
    WHERE published_at BETWEEN NEW.published_at - 86400000 AND NEW.published_at + 86400000
      AND (title_key = NEW.title_key OR version = NEW.version) AND game_id IN (
        WITH RECURSIVE chain(id, hops) AS (
          SELECT NEW.game_id, 0
          UNION ALL SELECT g.merged_into, chain.hops + 1 FROM chain JOIN games g ON g.id = chain.id
          WHERE g.merged_into IS NOT NULL AND chain.hops < 32
        ), members(id, hops) AS (
          SELECT chain.id, 0 FROM chain JOIN games g ON g.id = chain.id WHERE g.merged_into IS NULL
          UNION ALL SELECT g.id, members.hops + 1 FROM members JOIN games g ON g.merged_into = members.id WHERE members.hops < 32
        ) SELECT id FROM members
      )
    ON CONFLICT(source, source_url) DO NOTHING;
END;

-- The Steam row can also arrive between a publisher poll's read and its save.
CREATE TRIGGER publisher_news_match_existing_steam AFTER INSERT ON publisher_news_items
BEGIN
  INSERT INTO publisher_news_steam_aliases (source, source_url, appid, event_id)
    SELECT NEW.source, NEW.source_url, min(s.appid), min(s.event_id)
    FROM steam_news_items s
    WHERE s.published_at = NEW.published_at AND s.title_key = NEW.title_key AND s.game_id IN (
      WITH RECURSIVE members(id, hops) AS (
        SELECT NEW.game_id, 0
        UNION ALL SELECT g.id, members.hops + 1 FROM members JOIN games g ON g.merged_into = members.id WHERE members.hops < 32
      ) SELECT id FROM members
    )
      AND s.source_url = 'https://store.steampowered.com/news/app/' || s.appid || '/view/' || s.event_id
    HAVING count(*) = 1
    ON CONFLICT(source, source_url) DO NOTHING;
  INSERT INTO publisher_news_steam_holds (source, source_url)
    SELECT NEW.source, NEW.source_url
    WHERE NOT EXISTS (SELECT 1 FROM publisher_news_steam_aliases WHERE source = NEW.source AND source_url = NEW.source_url)
      AND EXISTS (
        WITH RECURSIVE members(id, hops) AS (
          SELECT NEW.game_id, 0
          UNION ALL SELECT g.id, members.hops + 1 FROM members JOIN games g ON g.merged_into = members.id WHERE members.hops < 32
        ) SELECT 1 FROM members JOIN steam_news_items s ON s.game_id = members.id
          WHERE s.published_at BETWEEN NEW.published_at - 86400000 AND NEW.published_at + 86400000
            AND (s.title_key = NEW.title_key OR s.version = NEW.version)
            AND s.source_url = 'https://store.steampowered.com/news/app/' || s.appid || '/view/' || s.event_id
      )
    ON CONFLICT(source, source_url) DO NOTHING;
END;

INSERT INTO schema_version (version) VALUES (34);
