-- The deals recency index already covers discounted prices. Keep a second,
-- sparse time range for drops at regular prices (including rounded discounts).
CREATE TABLE steam_export_regular_price_drops (
  changed_at INTEGER NOT NULL,
  product_id TEXT NOT NULL,
  region TEXT NOT NULL,
  PRIMARY KEY (changed_at, product_id, region)
) STRICT, WITHOUT ROWID;

CREATE VIEW steam_export_regular_price_drop_candidates AS
SELECT p.changed_at, p.product_id, p.region
FROM price_current p
WHERE p.store = 'steam' AND p.status = 'priced' AND p.discount_percent = 0
  AND p.api_sellable = 1 AND p.source_route IN ('store_api', 'scrape')
  AND p.final_minor < (
    SELECT CASE WHEN h.status = 'priced' AND h.api_sellable = 1 AND h.currency = p.currency
      AND h.source_route IN ('store_api', 'scrape') THEN h.final_minor END
    FROM game_price_snapshot h
    WHERE h.store = p.store AND h.product_id = p.product_id AND h.region = p.region AND h.observed_at < p.changed_at
    ORDER BY h.observed_at DESC LIMIT 1
  );

INSERT INTO steam_export_regular_price_drops
SELECT * FROM steam_export_regular_price_drop_candidates;

-- The refresh transaction stores history before updating the current row.
-- Triggers also keep the projection current while an older Worker is active.
CREATE TRIGGER steam_export_regular_price_drop_insert AFTER INSERT ON price_current
WHEN NEW.store = 'steam' AND NEW.discount_percent = 0
BEGIN
  INSERT INTO steam_export_regular_price_drops
  SELECT * FROM steam_export_regular_price_drop_candidates
  WHERE product_id = NEW.product_id AND region = NEW.region;
END;

CREATE TRIGGER steam_export_regular_price_drop_update
AFTER UPDATE OF store, product_id, region, changed_at, status, currency, discount_percent, final_minor, source_route, api_sellable
ON price_current
WHEN (OLD.store = 'steam' AND OLD.discount_percent = 0) OR (NEW.store = 'steam' AND NEW.discount_percent = 0)
BEGIN
  DELETE FROM steam_export_regular_price_drops
  WHERE OLD.store = 'steam' AND OLD.discount_percent = 0
    AND changed_at = OLD.changed_at AND product_id = OLD.product_id AND region = OLD.region;
  INSERT INTO steam_export_regular_price_drops
  SELECT * FROM steam_export_regular_price_drop_candidates
  WHERE NEW.store = 'steam' AND NEW.discount_percent = 0 AND product_id = NEW.product_id AND region = NEW.region;
END;

CREATE TRIGGER steam_export_regular_price_drop_delete AFTER DELETE ON price_current
WHEN OLD.store = 'steam' AND OLD.discount_percent = 0
BEGIN
  DELETE FROM steam_export_regular_price_drops
  WHERE changed_at = OLD.changed_at AND product_id = OLD.product_id AND region = OLD.region;
END;

-- Historical loads may append an older observation without changing the current row.
CREATE TRIGGER steam_export_regular_price_drop_history AFTER INSERT ON game_price_snapshot
WHEN NEW.store = 'steam' AND EXISTS (
  SELECT 1 FROM price_current p
  WHERE p.store = NEW.store AND p.product_id = NEW.product_id AND p.region = NEW.region
    AND p.discount_percent = 0 AND p.changed_at > NEW.observed_at
)
BEGIN
  DELETE FROM steam_export_regular_price_drops
  WHERE (changed_at, product_id, region) = (
    SELECT p.changed_at, p.product_id, p.region FROM price_current p
    WHERE p.store = NEW.store AND p.product_id = NEW.product_id AND p.region = NEW.region
  );
  INSERT INTO steam_export_regular_price_drops
  SELECT * FROM steam_export_regular_price_drop_candidates
  WHERE product_id = NEW.product_id AND region = NEW.region;
END;

INSERT INTO schema_version (version) VALUES (41);
