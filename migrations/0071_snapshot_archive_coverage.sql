-- d1: planned index build
-- Cover checkArchiveCoverage's UTC day range across all products and regions.
-- One entry per existing snapshot and one extra D1 write per new snapshot.
CREATE INDEX game_price_snapshot_store_time ON game_price_snapshot(store, observed_at);
