-- Exact store product, market and platform. Relationships do not transfer these facts.
CREATE TABLE release_availability (
  store TEXT NOT NULL,
  namespace TEXT NOT NULL,
  product_id TEXT NOT NULL,
  market TEXT NOT NULL CHECK (market IN ('us', 'gb', 'de', 'jp', 'br', 'ca')),
  platform TEXT NOT NULL,
  observation TEXT NOT NULL CHECK (observation IN ('listed', 'upcoming', 'delisted')),
  checked_at INTEGER NOT NULL CHECK (checked_at BETWEEN 1 AND 253402300799999),
  release_date TEXT,
  release_time TEXT,
  -- A reviewed official Steam community announcement. Only its extracted date and reference are stored.
  announcement_gid TEXT,
  announcement_publisher TEXT,
  announcement_feed TEXT,
  PRIMARY KEY (store, namespace, product_id, market, platform),
  CHECK (
    (store = 'steam' AND namespace = 'app' AND platform IN ('windows', 'macos', 'linux')
      AND length(product_id) BETWEEN 1 AND 10 AND product_id GLOB '[1-9]*' AND product_id NOT GLOB '*[^0-9]*')
    OR (store = 'xbox' AND namespace = 'product' AND platform IN ('xbox-one', 'xbox-series')
      AND length(product_id) = 12 AND product_id NOT GLOB '*[^0-9A-Z]*')
  ),
  CHECK (release_date IS NULL OR date(release_date, '+0 days') IS release_date),
  CHECK (release_time IS NULL OR (
    release_date IS NULL
    AND release_time GLOB '????-??-??T[0-2][0-9]:[0-5][0-9]:[0-5][0-9]*'
    AND substr(release_time, 12, 2) <= '23'
    AND (
      (length(release_time) = 20 AND substr(release_time, -1) = 'Z')
      OR (length(release_time) = 25 AND substr(release_time, -6) GLOB '[+-][0-2][0-9]:[0-5][0-9]')
    )
    AND date(substr(release_time, 1, 10), '+0 days') IS substr(release_time, 1, 10)
    AND unixepoch(release_time) IS NOT NULL
  )),
  CHECK ((announcement_gid IS NULL) = (announcement_publisher IS NULL)),
  CHECK ((announcement_gid IS NULL) = (announcement_feed IS NULL)),
  CHECK (announcement_gid IS NULL OR (
    store = 'steam' AND length(announcement_gid) BETWEEN 1 AND 20
    AND announcement_gid GLOB '[1-9]*' AND announcement_gid NOT GLOB '*[^0-9]*'
    AND announcement_feed = 'steam_community_announcements'
    AND length(announcement_publisher) BETWEEN 1 AND 80
    AND (release_date IS NOT NULL OR release_time IS NOT NULL)
  ))
) STRICT, WITHOUT ROWID;

-- Initial observations from the official products documented in docs/availability.md.
-- The Steam app-level date is the original Windows release. macOS has its own row.
INSERT INTO release_availability
  (store, namespace, product_id, market, platform, observation, checked_at, release_date)
VALUES
  ('steam', 'app', '1091500', 'us', 'windows', 'listed', unixepoch('2026-12-04T23:19:00Z') * 1000, '2020-12-09'),
  ('steam', 'app', '1091500', 'jp', 'windows', 'listed', unixepoch('2026-12-04T23:19:00Z') * 1000, '2020-12-09'),
  ('steam', 'app', '1091500', 'us', 'macos', 'listed', unixepoch('2026-12-04T23:19:00Z') * 1000, NULL),
  ('steam', 'app', '1091500', 'jp', 'macos', 'listed', unixepoch('2026-12-04T23:19:00Z') * 1000, NULL),
  ('xbox', 'product', 'BX3M8L83BBRW', 'us', 'xbox-one', 'listed', unixepoch('2026-12-04T23:19:00Z') * 1000, NULL),
  ('xbox', 'product', 'BX3M8L83BBRW', 'us', 'xbox-series', 'listed', unixepoch('2026-12-04T23:19:00Z') * 1000, NULL);

INSERT INTO schema_version (version) VALUES (36);
