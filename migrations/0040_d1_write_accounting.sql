-- Counter upserts now represent one or more refresh attempts. Old writers still
-- increment bookkeeping_batches once per write, so their saved count is zero.
ALTER TABLE price_refresh_day ADD COLUMN counter_rows_saved INTEGER NOT NULL DEFAULT 0;

-- A candidate's primary key already narrows maintenance to its product, market
-- and currency. Public history pagination keeps its separate partial index.
DROP INDEX IF EXISTS price_history_candidate_price;

INSERT INTO schema_version (version) VALUES (40);
