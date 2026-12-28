-- Counter upserts that ride in a price batch to save its observation_rows_written. They are row
-- writes but not refresh attempts, so bookkeeping_batches does not include them.
ALTER TABLE price_refresh_day ADD COLUMN observation_counter_rows INTEGER NOT NULL DEFAULT 0;
