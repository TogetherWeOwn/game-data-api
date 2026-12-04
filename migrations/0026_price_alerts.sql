CREATE TABLE price_alerts (
  id TEXT PRIMARY KEY,
  key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL,
  signing_secret TEXT NOT NULL,
  challenge TEXT NOT NULL,
  -- The empty value is a wildcard. At least one of the game and store is required.
  game_id TEXT NOT NULL,
  store TEXT NOT NULL,
  region TEXT NOT NULL,
  currency TEXT NOT NULL,
  drop_percent INTEGER CHECK (drop_percent BETWEEN 1 AND 100),
  target_minor INTEGER CHECK (target_minor >= 0),
  created_at INTEGER NOT NULL,
  verified_at INTEGER,
  CHECK (game_id <> '' OR store <> ''),
  CHECK ((drop_percent IS NULL) <> (target_minor IS NULL))
) STRICT;

CREATE INDEX price_alerts_key ON price_alerts(key_id, id);
CREATE INDEX price_alerts_scope ON price_alerts(region, currency, store, game_id, id) WHERE verified_at IS NOT NULL;

-- One durable outbox row per observed drop, regardless of how many customers subscribe.
CREATE TABLE price_alert_drops (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  store TEXT NOT NULL,
  product_id TEXT NOT NULL,
  region TEXT NOT NULL,
  currency TEXT NOT NULL,
  game_id TEXT NOT NULL,
  product_slug TEXT,
  previous_minor INTEGER NOT NULL,
  final_minor INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  cursor TEXT NOT NULL DEFAULT ''
) STRICT, WITHOUT ROWID;

CREATE INDEX price_alert_drops_observation ON price_alert_drops(store, region, observed_at);
CREATE INDEX price_alert_drops_order ON price_alert_drops(observed_at, id);

CREATE TABLE price_alert_deliveries (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  alert_id TEXT NOT NULL,
  key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  observed_at INTEGER NOT NULL,
  day INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'dead_letter', 'cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt_at INTEGER,
  last_http_status INTEGER,
  last_error TEXT,
  finished_at INTEGER,
  dispatch_at INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE INDEX price_alert_deliveries_log ON price_alert_deliveries(key_id, sequence DESC);
CREATE INDEX price_alert_deliveries_dispatch ON price_alert_deliveries(dispatch_at, sequence) WHERE state = 'pending';
CREATE INDEX price_alert_deliveries_expiry ON price_alert_deliveries(observed_at);

CREATE TABLE price_alert_usage (
  key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  day INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (day, key_id)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER price_alert_count_delivery AFTER INSERT ON price_alert_deliveries
BEGIN
  INSERT INTO price_alert_usage (key_id, day, count) VALUES (NEW.key_id, NEW.day, 1)
  ON CONFLICT (day, key_id) DO UPDATE SET count = count + 1;
END;

-- Only committed changes reach this trigger. A first observation, a late replay, and a
-- non-public or same-price update cannot produce an alert.
CREATE TRIGGER price_alert_capture_drop AFTER UPDATE OF final_minor ON price_current
WHEN OLD.status = 'priced' AND NEW.status = 'priced'
  AND OLD.api_sellable = 1 AND NEW.api_sellable = 1
  AND NEW.currency = OLD.currency AND NEW.final_minor < OLD.final_minor
  AND NEW.changed_at > OLD.changed_at
BEGIN
  INSERT INTO price_alert_drops
    (store, product_id, region, currency, game_id, product_slug, previous_minor, final_minor, observed_at)
  -- Follow the same 32-hop bound as catalog offer lookups, in both directions.
  WITH RECURSIVE chain(id, hops) AS (
    SELECT game_id, 0 FROM game_external_ids WHERE provider = NEW.store AND external_id = NEW.product_id
    UNION ALL
    SELECT g.merged_into, chain.hops + 1 FROM chain JOIN games g ON g.id = chain.id
    WHERE g.merged_into IS NOT NULL AND chain.hops < 32
  ), canonical(id) AS MATERIALIZED (
    SELECT chain.id FROM chain JOIN games g ON g.id = chain.id WHERE g.merged_into IS NULL
  ), members(id, hops) AS (
    SELECT id, 0 FROM canonical
    UNION ALL
    SELECT g.id, members.hops + 1 FROM members JOIN games g ON g.merged_into = members.id
    WHERE members.hops < 32
  )
  SELECT NEW.store, NEW.product_id, NEW.region, NEW.currency, COALESCE((SELECT id FROM canonical), ''),
    (SELECT slug FROM store_product_slug WHERE store = NEW.store AND product_id = NEW.product_id),
    OLD.final_minor, NEW.final_minor, NEW.changed_at
  WHERE EXISTS (
    SELECT 1 FROM price_alerts a
    JOIN api_keys k ON k.id = a.key_id JOIN accounts account ON account.id = k.account_id
    WHERE a.verified_at IS NOT NULL AND a.verified_at <= NEW.changed_at
      AND a.region = NEW.region AND a.currency = NEW.currency
      AND a.store IN ('', NEW.store) AND a.game_id IN (SELECT '' UNION ALL SELECT id FROM members)
      AND k.status = 'active' AND (k.expires_at IS NULL OR k.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      AND account.status = 'active' AND account.plan IN ('starter', 'pro', 'business')
      AND ((a.drop_percent IS NOT NULL AND NEW.final_minor * 100 <= OLD.final_minor * (100 - a.drop_percent))
        OR (a.target_minor IS NOT NULL AND OLD.final_minor > a.target_minor AND NEW.final_minor <= a.target_minor))
  );
END;

INSERT INTO schema_version (version) VALUES (26);
