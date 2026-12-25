-- A store can answer once without a price between the old and the new one. The unpriced row holds no amount, so the
-- drop is measured from the last price before the gap. Otherwise this is the trigger from 0029_price_alerts.sql.
DROP TRIGGER price_alert_capture_drop;
CREATE TRIGGER price_alert_capture_drop AFTER UPDATE OF final_minor ON price_current
WHEN NEW.status = 'priced' AND NEW.api_sellable = 1 AND NEW.changed_at > OLD.changed_at
  AND (OLD.status <> 'priced'
    OR (OLD.api_sellable = 1 AND NEW.currency = OLD.currency AND NEW.final_minor < OLD.final_minor))
BEGIN
  INSERT INTO price_alert_drops
    (store, product_id, region, currency, game_id, product_slug, previous_minor, final_minor, observed_at)
  -- Follow the same 32-hop bound as catalog offer lookups, in both directions.
  WITH RECURSIVE last_priced(currency, final_minor, api_sellable) AS MATERIALIZED (
    SELECT currency, final_minor, api_sellable FROM game_price_snapshot
    WHERE OLD.status <> 'priced' AND store = NEW.store AND product_id = NEW.product_id AND region = NEW.region
      AND observed_at < NEW.changed_at AND status = 'priced'
    ORDER BY observed_at DESC LIMIT 1
  ), previous(final_minor) AS MATERIALIZED (
    SELECT OLD.final_minor WHERE OLD.status = 'priced'
    UNION ALL
    SELECT final_minor FROM last_priced
    WHERE api_sellable = 1 AND currency = NEW.currency AND final_minor > NEW.final_minor
  ), chain(id, hops) AS (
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
    previous.final_minor, NEW.final_minor, NEW.changed_at
  FROM previous
  WHERE EXISTS (
    SELECT 1 FROM price_alerts a
    JOIN api_keys k ON k.id = a.key_id JOIN accounts account ON account.id = k.account_id
    WHERE a.verified_at IS NOT NULL AND a.verified_at <= NEW.changed_at
      AND a.region = NEW.region AND a.currency = NEW.currency
      AND a.store IN ('', NEW.store) AND a.game_id IN (SELECT '' UNION ALL SELECT id FROM members)
      AND k.status = 'active' AND (k.expires_at IS NULL OR k.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      AND account.status = 'active' AND account.plan IN ('starter', 'pro', 'business')
      AND ((a.drop_percent IS NOT NULL AND NEW.final_minor * 100 <= previous.final_minor * (100 - a.drop_percent))
        OR (a.target_minor IS NOT NULL AND previous.final_minor > a.target_minor AND NEW.final_minor <= a.target_minor))
  );
END;

INSERT INTO schema_version (version) VALUES (67);
