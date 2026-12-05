CREATE TABLE steam_news_takedowns (
  id TEXT PRIMARY KEY,
  appid INTEGER NOT NULL,
  requested_url TEXT NOT NULL,
  requested_gid TEXT,
  event_id TEXT,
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
  CHECK (requested_gid IS NOT NULL OR event_id IS NOT NULL),
  CHECK ((completed_at IS NULL AND completed_by IS NULL AND verification_ref IS NULL)
      OR (completed_at IS NOT NULL AND completed_at >= recorded_at AND completed_by IS NOT NULL AND verification_ref IS NOT NULL AND event_id IS NOT NULL))
) STRICT, WITHOUT ROWID;

CREATE INDEX steam_news_takedowns_due ON steam_news_takedowns(escalate_at)
  WHERE completed_at IS NULL AND escalated_at IS NULL;
CREATE INDEX steam_news_takedowns_open ON steam_news_takedowns(deadline_at, id) WHERE completed_at IS NULL;

-- These identifiers outlive catalog rows, feed history and the original aliases.
CREATE TABLE steam_news_tombstones (
  appid INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  source_url TEXT NOT NULL,
  PRIMARY KEY (appid, event_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE steam_news_tombstone_aliases (
  appid INTEGER NOT NULL,
  api_gid TEXT NOT NULL,
  event_id TEXT NOT NULL,
  PRIMARY KEY (appid, api_gid),
  FOREIGN KEY (appid, event_id) REFERENCES steam_news_tombstones(appid, event_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX steam_news_tombstone_aliases_by_event ON steam_news_tombstone_aliases(appid, event_id);
CREATE INDEX steam_news_aliases_by_event ON steam_news_aliases(appid, event_id);

-- The publication outbox carries identities only. Deleting the item cancels
-- pending work. A retry resolves the same identity against the primary.
CREATE TABLE steam_news_publications (
  appid INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  PRIMARY KEY (appid, event_id),
  FOREIGN KEY (appid, event_id) REFERENCES steam_news_items(appid, event_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TRIGGER steam_news_capture_publication AFTER INSERT ON steam_news_items
WHEN NEW.natural = 1
BEGIN
  INSERT INTO steam_news_publications (appid, event_id) VALUES (NEW.appid, NEW.event_id);
END;

CREATE TRIGGER steam_news_remove_content AFTER INSERT ON steam_news_tombstones
BEGIN
  INSERT INTO steam_news_tombstone_aliases (appid, api_gid, event_id)
    SELECT appid, api_gid, event_id FROM steam_news_aliases
    WHERE appid = NEW.appid AND event_id = NEW.event_id;
  DELETE FROM steam_news_items WHERE appid = NEW.appid AND event_id = NEW.event_id;
END;

CREATE TRIGGER steam_news_block_removed_insert BEFORE INSERT ON steam_news_items
WHEN EXISTS (SELECT 1 FROM steam_news_tombstones WHERE appid = NEW.appid AND event_id = NEW.event_id)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER steam_news_block_removed_alias BEFORE INSERT ON steam_news_aliases
WHEN EXISTS (SELECT 1 FROM steam_news_tombstone_aliases WHERE appid = NEW.appid AND api_gid = NEW.api_gid)
BEGIN
  SELECT RAISE(IGNORE);
END;

INSERT INTO schema_version (version) VALUES (42);
