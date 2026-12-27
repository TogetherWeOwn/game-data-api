-- A title edit can introduce a second exact match just like a new Steam post.
CREATE TRIGGER publisher_news_hold_edited_steam AFTER UPDATE OF title_key ON steam_news_items
WHEN OLD.title_key <> NEW.title_key
  AND NEW.source_url = 'https://store.steampowered.com/news/app/' || NEW.appid || '/view/' || NEW.event_id
  AND EXISTS (SELECT 1 FROM publisher_news_steam_matches WHERE appid IS NOT NULL)
BEGIN
  UPDATE publisher_news_steam_matches SET appid = NULL, event_id = NULL
  WHERE (source, source_url) IN (
    WITH RECURSIVE chain(id, hops) AS (
      SELECT NEW.game_id, 0
      UNION ALL SELECT g.merged_into, chain.hops + 1 FROM chain CROSS JOIN games g ON g.id = chain.id
      WHERE g.merged_into IS NOT NULL AND chain.hops < 32
    ), members(id, hops) AS (
      SELECT chain.id, 0 FROM chain CROSS JOIN games g ON g.id = chain.id WHERE g.merged_into IS NULL
      UNION ALL SELECT g.id, members.hops + 1 FROM members CROSS JOIN games g ON g.merged_into = members.id WHERE members.hops < 32
    ) SELECT m.source, m.source_url
      FROM members CROSS JOIN steam_news_items s ON s.game_id = members.id
      CROSS JOIN publisher_news_steam_matches m ON m.appid = s.appid AND m.event_id = s.event_id
      WHERE s.published_at = NEW.published_at AND s.title_key = NEW.title_key
        AND (s.appid, s.event_id) <> (NEW.appid, NEW.event_id)
        AND NOT EXISTS (SELECT 1 FROM publisher_news_tombstones t WHERE t.source = m.source AND t.source_url = m.source_url)
  );
END;

-- Once an alias becomes a hold, removal counts exact matches by digest.
-- A missing legacy digest must not make the other post look unique.
CREATE TRIGGER publisher_news_hash_held_matches BEFORE UPDATE OF appid ON publisher_news_steam_matches
WHEN OLD.appid IS NOT NULL AND NEW.appid IS NULL AND OLD.title_hash IS NOT NULL
BEGIN
  UPDATE steam_news_items SET title_hash = OLD.title_hash
  WHERE title_hash IS NULL AND (game_id, published_at, title_key) IN (
    WITH RECURSIVE chain(id, hops) AS (
      SELECT OLD.game_id, 0
      UNION ALL SELECT g.merged_into, chain.hops + 1 FROM chain CROSS JOIN games g ON g.id = chain.id
      WHERE g.merged_into IS NOT NULL AND chain.hops < 32
    ), members(id, hops) AS (
      SELECT chain.id, 0 FROM chain CROSS JOIN games g ON g.id = chain.id WHERE g.merged_into IS NULL
      UNION ALL SELECT g.id, members.hops + 1 FROM members CROSS JOIN games g ON g.merged_into = members.id WHERE members.hops < 32
    ) SELECT members.id, OLD.published_at, s.title_key FROM members CROSS JOIN steam_news_items s
      WHERE s.appid = OLD.appid AND s.event_id = OLD.event_id
        AND (s.title_hash IS NULL OR s.title_hash = OLD.title_hash)
  );
END;

-- A catalog merge can introduce an exact peer without writing either post.
-- Recheck the current family before a takedown follows the alias in either direction.
CREATE VIEW publisher_news_ambiguous_aliases AS
SELECT m.source, m.source_url, m.appid, m.event_id
FROM publisher_news_steam_matches m JOIN steam_news_items s USING (appid, event_id)
WHERE m.appid IS NOT NULL AND EXISTS (
  WITH RECURSIVE chain(id, hops) AS (
    SELECT m.game_id, 0
    UNION ALL SELECT g.merged_into, chain.hops + 1 FROM chain CROSS JOIN games g ON g.id = chain.id
    WHERE g.merged_into IS NOT NULL AND chain.hops < 32
  ), members(id, hops) AS MATERIALIZED (
    SELECT chain.id, 0 FROM chain CROSS JOIN games g ON g.id = chain.id WHERE g.merged_into IS NULL
    UNION ALL SELECT g.id, members.hops + 1 FROM members CROSS JOIN games g ON g.merged_into = members.id WHERE members.hops < 32
  )
  SELECT 1 FROM members CROSS JOIN steam_news_items peer ON peer.game_id = members.id
  WHERE peer.published_at = m.published_at AND peer.title_key = s.title_key
    AND (peer.appid, peer.event_id) <> (m.appid, m.event_id)
    AND peer.source_url = 'https://store.steampowered.com/news/app/' || peer.appid || '/view/' || peer.event_id
  UNION ALL
  SELECT 1 FROM members CROSS JOIN steam_news_tombstones peer ON peer.game_id = members.id
  WHERE peer.published_at = m.published_at AND peer.title_hash = m.title_hash AND peer.title_hash IS NOT NULL
    AND (peer.appid, peer.event_id) <> (m.appid, m.event_id)
);

CREATE TRIGGER publisher_news_recheck_publisher_removal BEFORE INSERT ON publisher_news_tombstones
BEGIN
  UPDATE publisher_news_steam_matches SET appid = NULL, event_id = NULL
  WHERE (source, source_url) IN (
    SELECT source, source_url FROM publisher_news_ambiguous_aliases
    WHERE source = NEW.source AND source_url = NEW.source_url
  );
END;

CREATE TRIGGER publisher_news_recheck_steam_removal BEFORE INSERT ON steam_news_tombstones
BEGIN
  UPDATE publisher_news_steam_matches SET appid = NULL, event_id = NULL
  WHERE (source, source_url) IN (
    SELECT source, source_url FROM publisher_news_ambiguous_aliases
    WHERE appid = NEW.appid AND event_id = NEW.event_id
  );
END;
