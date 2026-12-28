-- What each relayed page planned for its sweep, so the sweep's total can be held under a budget
-- (src/prices/listing.ts). Null on rows of stores the Worker reads itself and on rows an older Worker wrote.
ALTER TABLE listing_dispatch ADD COLUMN sweep TEXT;
ALTER TABLE listing_dispatch ADD COLUMN planned INTEGER;

CREATE INDEX listing_dispatch_sweep ON listing_dispatch(sweep, name, planned) WHERE sweep IS NOT NULL;
