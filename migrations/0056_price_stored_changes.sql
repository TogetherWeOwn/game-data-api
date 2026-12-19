-- The exact number of price changes a store stored on a day, counted from the history when the day is
-- archived. Written only where it differs from `changes`, so NULL means no gap was found, or the day
-- was never compared (not archived yet, or archived before this migration).
ALTER TABLE price_refresh_day ADD COLUMN stored_changes INTEGER;
