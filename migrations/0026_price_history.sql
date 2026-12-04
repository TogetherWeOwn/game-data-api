-- Keep the public pagination index build separate from the rollup backfills.
CREATE INDEX game_price_snapshot_public_history ON game_price_snapshot (store, product_id, region, observed_at)
  WHERE api_sellable = 1 AND source_route != 'affiliate_feed';
