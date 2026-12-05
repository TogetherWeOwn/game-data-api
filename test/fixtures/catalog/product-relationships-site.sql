-- Isolated workers.dev data. The normal migrations seed the official edges.
INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata) VALUES
  ('437c448b-52ee-4ed1-8c08-eac3d87c2384', 'relationships-proof', 'Fixture', 'fixture', 'igdb',
    '{"genres":["fixture"],"cover_image_id":"co1wyy","igdb_game_url":"https://www.igdb.com/games/fixture"}');
INSERT INTO games (id, slug, display_name, search_name, display_source, merged_into) VALUES
  ('eefcba70-dea8-4828-afcd-96bbf05c58df', 'relationships-proof-old', 'Old fixture', 'old fixture', 'steam',
    '437c448b-52ee-4ed1-8c08-eac3d87c2384');
INSERT INTO game_external_ids (provider, external_id, game_id, store_game_id) VALUES
  ('steam', '1091500', '437c448b-52ee-4ed1-8c08-eac3d87c2384', 'eefcba70-dea8-4828-afcd-96bbf05c58df'),
  ('xbox', 'BX3M8L83BBRW', '437c448b-52ee-4ed1-8c08-eac3d87c2384', NULL);
