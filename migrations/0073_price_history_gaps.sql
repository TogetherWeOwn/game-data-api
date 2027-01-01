-- A malformed minimum may already have evicted a cheaper valid change from
-- the candidate index. Record gaps in the same transaction as the deletion.
-- These amounts can disprove a higher low, never supply a public observation.
CREATE TABLE price_history_gap (
  store TEXT NOT NULL,
  product_id TEXT NOT NULL,
  region TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  currency TEXT NOT NULL,
  initial_minor INTEGER NOT NULL,
  final_minor INTEGER NOT NULL,
  discount_percent INTEGER NOT NULL,
  sale_ends_at INTEGER,
  api_sellable INTEGER NOT NULL,
  source_route TEXT NOT NULL,
  PRIMARY KEY (store, product_id, region, observed_at)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER price_history_gap_on_delete AFTER DELETE ON game_price_snapshot
WHEN OLD.status = 'priced'
BEGIN
  INSERT INTO price_history_gap VALUES (
    OLD.store, OLD.product_id, OLD.region, OLD.observed_at, OLD.currency,
    OLD.initial_minor, OLD.final_minor, OLD.discount_percent, OLD.sale_ends_at,
    OLD.api_sellable, OLD.source_route
  );
END;

CREATE TRIGGER price_history_gap_on_restore AFTER INSERT ON game_price_snapshot
BEGIN
  DELETE FROM price_history_gap WHERE store = NEW.store AND product_id = NEW.product_id
    AND region = NEW.region AND observed_at = NEW.observed_at;
END;
