INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata)
VALUES
  ('e6761b29-0000-4000-8000-000000000001', 'fixture-canonical', 'Canonical', 'canonical', 'igdb',
    '{"igdb_game_url":"https://www.igdb.com/games/fixture-canonical","genres":["IGDB fixture"]}'),
  ('e6761b29-0000-4000-8000-000000000002', 'fixture-old', 'Old', 'old', 'steam', NULL),
  ('e6761b29-0000-4000-8000-000000000003', 'fixture-older', 'Older', 'older', 'steam', NULL),
  ('e6761b29-0000-4000-8000-000000000004', 'fixture-untracked', 'Untracked', 'untracked', 'steam', NULL),
  ('e6761b29-0000-4000-8000-000000000005', 'fixture-empty', 'Empty', 'empty', 'steam', NULL),
  ('e6761b29-0000-4000-8000-000000000006', 'fixture-stale', 'Stale', 'stale', 'steam', NULL),
  ('e6761b29-0000-4000-8000-000000000007', 'fixture-pending', 'Pending', 'pending', 'steam', NULL);

UPDATE games SET merged_into = 'e6761b29-0000-4000-8000-000000000001'
WHERE id = 'e6761b29-0000-4000-8000-000000000002';

UPDATE games SET merged_into = 'e6761b29-0000-4000-8000-000000000002'
WHERE id = 'e6761b29-0000-4000-8000-000000000003';

INSERT INTO game_external_ids (provider, external_id, game_id)
VALUES
  ('igdb', '527', 'e6761b29-0000-4000-8000-000000000001'),
  ('steam', '90101', 'e6761b29-0000-4000-8000-000000000001'),
  ('steam', '90102', 'e6761b29-0000-4000-8000-000000000003'),
  ('steam', '90104', 'e6761b29-0000-4000-8000-000000000004'),
  ('steam', '90105', 'e6761b29-0000-4000-8000-000000000005'),
  ('steam', '90106', 'e6761b29-0000-4000-8000-000000000006'),
  ('steam', '90107', 'e6761b29-0000-4000-8000-000000000007');

INSERT INTO steam_news_cohort (appid) VALUES (90101), (90102), (90105), (90106), (90107);

INSERT INTO steam_news_sources (appid, first_success, last_success)
VALUES
  (90101, 1699999999000, unixepoch() * 1000),
  (90102, 1699999999000, unixepoch() * 1000),
  (90105, 1699999999000, unixepoch() * 1000),
  (90106, 1699999999000, unixepoch() * 1000 - 3600000);

WITH posts(appid, event_id, member, published_at, title, source_url, kind, version, build, changed_value, summary, body_hash, rights) AS (
  VALUES
    (90101, '808', '1', 1700000000000, '  Patch 1.4 — damage  ', NULL, 'patch', '1.4', '112',
      '{"metric":"damage","before":"30","after":"27","media_url":"https://example.test/hidden","excerpt":"hidden"}',
      'Update 1.4 reduces the damage value from 30 to 27.', lower(hex(zeroblob(32))), 'clear'),
    (90102, '808', '3', 1700000000000, 'Other app patch', NULL, 'patch', NULL, NULL, NULL, NULL, NULL, 'clear'),
    (90102, '807', '3', 1700000000000, 'Reserved hotfix', NULL, 'hotfix', '1.4.1', NULL, NULL, NULL, NULL, 'reserved'),
    (90102, '806', '3', 1700000000000, 'Same time patch', NULL, 'patch', NULL, NULL, NULL, NULL, NULL, 'clear'),
    (90101, '805', '1', 1699999999000, 'Event with pending rights', NULL, 'event', NULL, NULL, NULL, NULL, NULL, 'unresolved'),
    (90101, '804', '1', 1699999998000, 'This title will be removed', NULL, 'news', NULL, NULL, NULL, 'This summary will be removed.', NULL, 'clear'),
    (90101, '809', '1', 1700000001000, 'Third-party press control', 'https://example.test/press', 'news', NULL, NULL, NULL, NULL, NULL, 'clear')
)
INSERT INTO steam_news_items (appid, event_id, game_id, published_at, first_seen_at, natural, title, title_key,
  source_url, kind, facts_kind, api_patch, version, build, changed_value, summary, body_hash, rights)
SELECT appid, event_id, 'e6761b29-0000-4000-8000-00000000000' || member, published_at, published_at, 1, title, title,
  coalesce(source_url, 'https://store.steampowered.com/news/app/' || appid || '/view/' || event_id),
  kind, kind, 0, version, build, changed_value, summary, body_hash, rights
FROM posts;
