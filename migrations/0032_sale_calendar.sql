-- Preserve the event IDs and existing minima from 0028. Region NULL means all regions
-- supported by the store. A cancelled row remains addressable in the calendar.
DROP TRIGGER price_history_minimum_on_snapshot;

CREATE TABLE price_sale_event_next (
  id TEXT PRIMARY KEY CHECK (id != 'all-time'),
  store TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL CHECK (ends_at > starts_at),
  region TEXT,
  cancelled_at INTEGER,
  name TEXT CHECK (length(name) BETWEEN 1 AND 100),
  source_url TEXT,
  CHECK ((name IS NULL) = (source_url IS NULL)),
  CHECK (source_url IS NULL OR (store = 'steam' AND (
    source_url = 'https://partner.steamgames.com/doc/marketing/upcoming_events'
    OR (instr(source_url, 'https://partner.steamgames.com/doc/marketing/upcoming_events/') = 1
      AND substr(source_url, length('https://partner.steamgames.com/doc/marketing/upcoming_events/') + 1) GLOB '[a-z0-9_]*'
      AND substr(source_url, length('https://partner.steamgames.com/doc/marketing/upcoming_events/') + 1)
        NOT GLOB '*[^a-z0-9_/]*')
  )))
) STRICT, WITHOUT ROWID;

INSERT INTO price_sale_event_next (id, store, starts_at, ends_at, name, source_url)
SELECT id, store, starts_at, ends_at,
  CASE id
    WHEN 'steam-winter-2026' THEN 'Steam Winter Sale 2026'
    WHEN 'steam-spring-2027' THEN 'Steam Spring Sale 2027'
    WHEN 'steam-summer-2027' THEN 'Steam Summer Sale 2027'
  END,
  CASE id
    WHEN 'steam-winter-2026' THEN 'https://partner.steamgames.com/doc/marketing/upcoming_events/2026_winter_sale'
    WHEN 'steam-spring-2027' THEN 'https://partner.steamgames.com/doc/marketing/upcoming_events'
    WHEN 'steam-summer-2027' THEN 'https://partner.steamgames.com/doc/marketing/upcoming_events'
  END
FROM price_sale_event;

DROP TABLE price_sale_event;
ALTER TABLE price_sale_event_next RENAME TO price_sale_event;
CREATE INDEX price_sale_event_store_start ON price_sale_event (store, starts_at, id);

CREATE TRIGGER price_history_minimum_on_snapshot AFTER INSERT ON game_price_snapshot
WHEN NEW.status = 'priced' AND NEW.api_sellable = 1 AND NEW.source_route != 'affiliate_feed'
BEGIN
  INSERT INTO price_history_minimum (store, product_id, region, scope, currency, observed_at, final_minor)
  SELECT NEW.store, NEW.product_id, NEW.region, scope, NEW.currency, NEW.observed_at, NEW.final_minor
  FROM (
    SELECT 'all-time' AS scope
    UNION ALL
    SELECT id FROM price_sale_event
    WHERE store = NEW.store AND starts_at <= NEW.observed_at AND NEW.observed_at < ends_at
      AND cancelled_at IS NULL AND (region IS NULL OR region = NEW.region)
      AND NEW.final_minor < NEW.initial_minor
  ) WHERE TRUE
  ON CONFLICT (store, product_id, region, scope, currency) DO UPDATE SET
    final_minor = excluded.final_minor, observed_at = excluded.observed_at
  WHERE excluded.final_minor < price_history_minimum.final_minor
    OR (excluded.final_minor = price_history_minimum.final_minor AND excluded.observed_at > price_history_minimum.observed_at);
END;

-- Replay only for new past/active windows and corrections. Drive the snapshot range seeks with
-- the all-time rows. They cover every public product, region and currency in the observation log.
CREATE VIEW price_sale_observation AS
SELECT e.id AS scope, s.store, s.product_id, s.region, s.currency, s.observed_at, s.final_minor
FROM price_sale_event e
CROSS JOIN price_history_minimum m
CROSS JOIN game_price_snapshot s
WHERE e.cancelled_at IS NULL AND m.store = e.store AND m.scope = 'all-time'
  AND (e.region IS NULL OR m.region = e.region)
  AND s.store = m.store AND s.product_id = m.product_id AND s.region = m.region AND s.currency = m.currency
  AND s.observed_at >= e.starts_at AND s.observed_at < e.ends_at
  AND s.status = 'priced' AND s.final_minor < s.initial_minor AND s.api_sellable = 1 AND s.source_route != 'affiliate_feed';

CREATE TRIGGER price_sale_event_fixed_identity BEFORE UPDATE OF id, store ON price_sale_event
WHEN NEW.id IS NOT OLD.id OR NEW.store IS NOT OLD.store
BEGIN
  SELECT RAISE(ABORT, 'sale event id and store are immutable');
END;

CREATE TRIGGER price_sale_event_on_insert AFTER INSERT ON price_sale_event
WHEN NEW.cancelled_at IS NULL
BEGIN
  INSERT INTO price_history_minimum (store, product_id, region, scope, currency, observed_at, final_minor)
  SELECT store, product_id, region, scope, currency, observed_at, final_minor FROM (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY product_id, region, currency ORDER BY final_minor, observed_at DESC) AS position
    FROM price_sale_observation WHERE scope = NEW.id
  ) WHERE position = 1;
END;

CREATE TRIGGER price_sale_event_on_change AFTER UPDATE OF starts_at, ends_at, region, cancelled_at ON price_sale_event
WHEN OLD.starts_at IS NOT NEW.starts_at OR OLD.ends_at IS NOT NEW.ends_at
  OR OLD.region IS NOT NEW.region OR OLD.cancelled_at IS NOT NEW.cancelled_at
BEGIN
  DELETE FROM price_history_minimum WHERE store = OLD.store AND scope = OLD.id;
  INSERT INTO price_history_minimum (store, product_id, region, scope, currency, observed_at, final_minor)
  SELECT store, product_id, region, scope, currency, observed_at, final_minor FROM (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY product_id, region, currency ORDER BY final_minor, observed_at DESC) AS position
    FROM price_sale_observation WHERE scope = NEW.id
  ) WHERE position = 1;
END;

-- Use cancellation to withdraw a published event and keep its ID.
CREATE TRIGGER price_sale_event_on_delete AFTER DELETE ON price_sale_event
BEGIN
  DELETE FROM price_history_minimum WHERE store = OLD.store AND scope = OLD.id;
END;

INSERT INTO schema_version (version) VALUES (32);
