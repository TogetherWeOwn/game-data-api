-- Synthetic states for local and isolated test-site proof. Store and announcement links are illustrative.
INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata) VALUES
  ('b8a60000-1000-4000-8000-000000000001', 'availability-fixture', 'Fixture', 'fixture', 'igdb',
   '{"platforms":["IGDB-only platform"],"first_release_date":1234567890,"summary":"Third-party press body","cover_image_id":"co123","screenshot_image_ids":["sc123"]}'),
  ('b8a60000-1000-4000-8000-000000000002', 'unmapped-fixture', 'Unmapped', 'unmapped', 'igdb', '{}'),
  ('b8a60000-1000-4000-8000-000000000004', 'edition-fixture', 'Edition', 'edition', 'steam', NULL);

INSERT INTO games (id, slug, display_name, search_name, display_source, merged_into) VALUES
  ('b8a60000-1000-4000-8000-000000000003', 'availability-old', 'Old', 'old', 'steam',
   'b8a60000-1000-4000-8000-000000000001');

INSERT INTO game_external_ids (provider, external_id, game_id) VALUES
  ('steam', '409810001', 'b8a60000-1000-4000-8000-000000000003'),
  ('xbox', 'ABC123456789', 'b8a60000-1000-4000-8000-000000000001'),
  ('gog', '999901', 'b8a60000-1000-4000-8000-000000000001'),
  ('igdb', '9999', 'b8a60000-1000-4000-8000-000000000002'),
  ('steam', '409810002', 'b8a60000-1000-4000-8000-000000000004'),
  ('xbox', 'ABC123456790', 'b8a60000-1000-4000-8000-000000000004');

INSERT INTO store_product_slug (store, product_id, slug, observed_at)
VALUES ('gog', '999901', 'availability_fixture', unixepoch() * 1000);

WITH fixture(store, namespace, product_id, market, platform, observation, age, release_date, release_time, gid) AS (
  VALUES
    ('steam', 'app', '409810001', 'us', 'windows', 'listed', 0, '2026-10-28', NULL, NULL),
    ('steam', 'app', '409810001', 'us', 'macos', 'upcoming', 0, NULL, '2099-10-30T20:30:00-07:00', '1805431065307946'),
    ('steam', 'app', '409810001', 'jp', 'macos', 'upcoming', 0, '2099-10-31', NULL, NULL),
    ('steam', 'app', '409810001', 'gb', 'macos', 'upcoming', 0, NULL, '2099-10-31T02:30:00+00:00', NULL),
    ('steam', 'app', '409810001', 'gb', 'windows', 'listed', 2678400, NULL, NULL, NULL),
    ('steam', 'app', '409810001', 'jp', 'windows', 'upcoming', 0, NULL, '2000-10-31T08:30:00+09:00', NULL),
    ('steam', 'app', '409810001', 'ca', 'windows', 'delisted', 0, NULL, NULL, NULL),
    ('steam', 'app', '409810001', 'de', 'windows', 'listed', 0, NULL, NULL, NULL),
    ('steam', 'app', '409810001', 'br', 'windows', 'listed', 0, NULL, NULL, NULL),
    ('steam', 'app', '409810002', 'us', 'windows', 'upcoming', 345600, NULL, NULL, NULL),
    ('steam', 'app', '409810003', 'us', 'windows', 'listed', 0, NULL, NULL, NULL),
    ('xbox', 'product', 'ABC123456789', 'gb', 'xbox-one', 'delisted', 60, NULL, NULL, NULL),
    ('xbox', 'product', 'ABC123456789', 'us', 'xbox-one', 'delisted', 60, NULL, NULL, NULL),
    ('xbox', 'product', 'ABC123456789', 'us', 'xbox-series', 'listed', 0, NULL, NULL, NULL)
)
INSERT INTO release_availability SELECT store, namespace, product_id, market, platform, observation,
  (unixepoch() - age) * 1000, release_date, release_time, gid, CASE WHEN gid IS NOT NULL THEN 'CD PROJEKT RED' END,
  CASE WHEN gid IS NOT NULL THEN 'steam_community_announcements' END FROM fixture;

WITH fixture(store, product_id, region, amount, age, route, sellable) AS (
  VALUES
    ('steam', '409810001', 'us', 0, 0, 'store_api', 1),
    ('steam', '409810001', 'br', 500, 0, 'affiliate_feed', 1),
    ('steam', '409810001', 'gb', 500, 0, 'store_api', 1),
    ('steam', '409810003', 'us', 500, 0, 'store_api', 1),
    ('xbox', 'ABC123456789', 'us', 700, 0, 'store_api', 1),
    ('xbox', 'ABC123456790', 'gb', 900, 0, 'store_api', 1),
    ('gog', '999901', 'us', 700, 0, 'store_api', 1),
    ('steam', '409810001', 'jp', 500, 300000, 'store_api', 1)
)
INSERT INTO price_current
  (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent, state_key, changed_at,
    source_route, fetch_step, api_sellable, source_ref, first_seen_at)
SELECT store, product_id, region, 'priced', CASE region WHEN 'gb' THEN 'GBP' WHEN 'jp' THEN 'JPY' ELSE 'USD' END,
  amount, amount, 0, 'fixture', (unixepoch() - age) * 1000,
  route, 'direct', sellable, 'raw/publisher-body-and-press-media', (unixepoch() - age) * 1000 FROM fixture;

INSERT INTO price_current
  (store, product_id, region, status, state_key, changed_at, source_route, fetch_step, api_sellable,
    source_ref, first_seen_at)
VALUES
  ('steam', '409810001', 'de', 'unavailable', 'fixture', unixepoch() * 1000, 'store_api', 'direct', 1,
    'fixture', unixepoch() * 1000),
  ('xbox', 'ABC123456789', 'gb', 'unavailable', 'fixture', unixepoch() * 1000, 'store_api', 'direct', 1,
    'fixture', unixepoch() * 1000);
