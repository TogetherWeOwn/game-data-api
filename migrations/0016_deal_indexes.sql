-- GET /v1/deals (src/offers/deals.ts): per sort, one partial index over all stores and one led by
-- store (for `store=`), holding only the resellable discounted rows, so every page is an ordered
-- index seek. Queries repeat the WHERE terms literally so SQLite can use these partial indexes.
CREATE INDEX price_current_deals_discount ON price_current(discount_percent DESC, store, product_id, region)
  WHERE status = 'priced' AND api_sellable = 1 AND discount_percent > 0;
CREATE INDEX price_current_deals_price ON price_current(currency, final_minor, store, product_id, region)
  WHERE status = 'priced' AND api_sellable = 1 AND discount_percent > 0;
CREATE INDEX price_current_deals_recent ON price_current(changed_at DESC, store, product_id, region)
  WHERE status = 'priced' AND api_sellable = 1 AND discount_percent > 0;
CREATE INDEX price_current_deals_store_discount ON price_current(store, discount_percent DESC, product_id, region)
  WHERE status = 'priced' AND api_sellable = 1 AND discount_percent > 0;
CREATE INDEX price_current_deals_store_price ON price_current(store, currency, final_minor, product_id, region)
  WHERE status = 'priced' AND api_sellable = 1 AND discount_percent > 0;
CREATE INDEX price_current_deals_store_recent ON price_current(store, changed_at DESC, product_id, region)
  WHERE status = 'priced' AND api_sellable = 1 AND discount_percent > 0;

-- Sellable-only reads (src/prices/read.ts) check whether a product ever had an unsellable
-- price (a priced snapshot). This holds only those snapshots, so the check is one empty-range lookup.
CREATE INDEX game_price_snapshot_unsellable ON game_price_snapshot(store, product_id, region)
  WHERE api_sellable = 0 AND status = 'priced';

INSERT INTO schema_version (version) VALUES (16);
