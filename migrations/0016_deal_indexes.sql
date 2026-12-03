-- GET /v1/deals (src/offers/deals.ts): one partial index per sort, holding only the resellable
-- discounted rows, so a page is an ordered index range. Queries repeat the WHERE terms literally
-- so SQLite can use these partial indexes.
CREATE INDEX price_current_deals_discount ON price_current(discount_percent DESC, store, product_id, region)
  WHERE status = 'priced' AND api_sellable = 1 AND discount_percent > 0;
CREATE INDEX price_current_deals_price ON price_current(currency, final_minor, store, product_id, region)
  WHERE status = 'priced' AND api_sellable = 1 AND discount_percent > 0;
CREATE INDEX price_current_deals_recent ON price_current(changed_at DESC, store, product_id, region)
  WHERE status = 'priced' AND api_sellable = 1 AND discount_percent > 0;

INSERT INTO schema_version (version) VALUES (16);
