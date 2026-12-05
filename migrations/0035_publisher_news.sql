ALTER TABLE steam_news_items ADD COLUMN title_hash TEXT CHECK (length(title_hash) = 64);
ALTER TABLE steam_news_tombstones ADD COLUMN game_id TEXT;
ALTER TABLE steam_news_tombstones ADD COLUMN published_at INTEGER;
ALTER TABLE steam_news_tombstones ADD COLUMN title_hash TEXT CHECK (length(title_hash) = 64);
CREATE INDEX steam_removed_releases ON steam_news_tombstones(game_id, published_at) WHERE title_hash IS NOT NULL;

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
  title_hash TEXT CHECK (length(title_hash) = 64),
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
  game_id TEXT,
  published_at INTEGER,
  title_hash TEXT CHECK (length(title_hash) = 64),
  PRIMARY KEY (source, source_url)
) STRICT, WITHOUT ROWID;
CREATE INDEX publisher_removed_releases ON publisher_news_tombstones(game_id, published_at) WHERE title_hash IS NOT NULL;

-- A takedown destroys the content but preserves a digest of its normalized
-- title, time and catalog identity for matching the opposite source.
CREATE TRIGGER publisher_news_capture_steam_removal BEFORE DELETE ON steam_news_items
WHEN OLD.title_hash IS NOT NULL
BEGIN
  UPDATE steam_news_tombstones SET game_id = OLD.game_id, published_at = OLD.published_at, title_hash = OLD.title_hash
    WHERE appid = OLD.appid AND event_id = OLD.event_id AND title_hash IS NULL;
END;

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
  UPDATE publisher_news_tombstones SET (game_id, published_at, title_hash) = (
    SELECT game_id, published_at, title_hash FROM publisher_news_items WHERE source = NEW.source AND source_url = NEW.source_url
  ) WHERE source = NEW.source AND source_url = NEW.source_url;
  DELETE FROM publisher_news_items WHERE source = NEW.source AND source_url = NEW.source_url;
  INSERT INTO steam_news_tombstones (appid, event_id, source_url)
    SELECT appid, event_id, 'https://store.steampowered.com/news/app/' || appid || '/view/' || event_id
    FROM publisher_news_steam_aliases WHERE source = NEW.source AND source_url = NEW.source_url
    ON CONFLICT(appid, event_id) DO NOTHING;
END;

-- A verified duplicate of an already-removed publisher post never enters
-- Steam history or its publication outbox.
CREATE TRIGGER publisher_news_block_removed_release BEFORE INSERT ON steam_news_items
WHEN NEW.title_hash IS NOT NULL
  AND NEW.source_url = 'https://store.steampowered.com/news/app/' || NEW.appid || '/view/' || NEW.event_id
  AND EXISTS (SELECT 1 FROM publisher_news_tombstones WHERE title_hash IS NOT NULL)
  AND EXISTS (
    WITH RECURSIVE chain(id, hops) AS (
      SELECT NEW.game_id, 0
      UNION ALL SELECT g.merged_into, chain.hops + 1 FROM chain JOIN games g ON g.id = chain.id
      WHERE g.merged_into IS NOT NULL AND chain.hops < 32
    ), members(id, hops) AS (
      SELECT chain.id, 0 FROM chain JOIN games g ON g.id = chain.id WHERE g.merged_into IS NULL
      UNION ALL SELECT g.id, members.hops + 1 FROM members JOIN games g ON g.merged_into = members.id WHERE members.hops < 32
    ) SELECT 1 FROM members JOIN publisher_news_tombstones t ON t.game_id = members.id
      WHERE t.published_at = NEW.published_at AND t.title_hash = NEW.title_hash AND t.title_hash IS NOT NULL
  )
BEGIN
  INSERT INTO steam_news_tombstones (appid, event_id, source_url, game_id, published_at, title_hash)
    VALUES (NEW.appid, NEW.event_id, NEW.source_url, NEW.game_id, NEW.published_at, NEW.title_hash)
    ON CONFLICT(appid, event_id) DO NOTHING;
  SELECT RAISE(IGNORE);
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
    SELECT NEW.source, NEW.source_url, min(appid), min(event_id)
    FROM (
      WITH RECURSIVE members(id, hops) AS (
          SELECT NEW.game_id, 0
          UNION ALL SELECT g.id, members.hops + 1 FROM members JOIN games g ON g.merged_into = members.id WHERE members.hops < 32
        )
      SELECT s.appid, s.event_id FROM members JOIN steam_news_items s ON s.game_id = members.id
      WHERE s.published_at = NEW.published_at AND s.title_key = NEW.title_key
        AND s.source_url = 'https://store.steampowered.com/news/app/' || s.appid || '/view/' || s.event_id
      UNION ALL
      SELECT t.appid, t.event_id FROM members JOIN steam_news_tombstones t ON t.game_id = members.id
      WHERE t.published_at = NEW.published_at AND t.title_hash = NEW.title_hash AND t.title_hash IS NOT NULL
    )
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
        UNION ALL SELECT 1 FROM members JOIN steam_news_tombstones t ON t.game_id = members.id
          WHERE t.published_at BETWEEN NEW.published_at - 86400000 AND NEW.published_at + 86400000
            AND t.title_hash = NEW.title_hash AND t.title_hash IS NOT NULL
      )
    ON CONFLICT(source, source_url) DO NOTHING;
END;

INSERT INTO schema_version (version) VALUES (35);
