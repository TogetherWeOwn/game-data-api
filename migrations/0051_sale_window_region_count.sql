-- d1: planned index build
-- Serves observeSaleWindows (src/prices/observed-sale.ts): the hourly count of one store's priced
-- and discounted products in its default region. The primary key leads with (store, product_id),
-- so that count scanned every region's rows for the store; Steam's six regions made it read six
-- rows for each one counted. This covering index holds only priced rows, ordered by store and
-- region, so the count reads just that region's entries and never opens the table. The count
-- repeats `status = 'priced'` literally so SQLite can use this partial index.
-- Costs one D1 row written on each priced price_current insert and on each upsert that rewrites one
-- (measured in docs/cost-performance.md); nothing on an unchanged offer.
CREATE INDEX price_current_region_discount ON price_current(store, region, discount_percent)
  WHERE status = 'priced';

INSERT INTO schema_version (version) VALUES (51);
