-- A catalog correction can move the Steam post without merging the game recorded on the match.
DROP VIEW publisher_news_ambiguous_aliases;

CREATE VIEW publisher_news_ambiguous_aliases AS
SELECT m.source, m.source_url, m.appid, m.event_id
FROM publisher_news_steam_matches m JOIN steam_news_items s USING (appid, event_id)
WHERE m.appid IS NOT NULL AND EXISTS (
  WITH RECURSIVE chain(id, hops) AS (
    SELECT s.game_id, 0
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
