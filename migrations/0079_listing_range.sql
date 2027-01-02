-- Only the first check of a bounded listing records the last confirmed sweep
-- and its highest page number (GOG) or in-range product offset (PSN).
ALTER TABLE price_check ADD COLUMN listing_sweep_at INTEGER;
ALTER TABLE price_check ADD COLUMN listing_last INTEGER;
