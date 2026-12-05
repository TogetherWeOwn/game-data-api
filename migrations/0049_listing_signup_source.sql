-- Developer listing channel a signup came from. The Worker accepts only allowlisted channels
-- (src/signup-source.ts); D1 checks the slug's shape so a new channel needs no migration.
ALTER TABLE signup_tokens ADD COLUMN listing_source TEXT
  CHECK (length(listing_source) BETWEEN 2 AND 32 AND listing_source NOT GLOB '*[^a-z0-9-]*');
ALTER TABLE accounts ADD COLUMN listing_source TEXT
  CHECK (length(listing_source) BETWEEN 2 AND 32 AND listing_source NOT GLOB '*[^a-z0-9-]*');

-- Anonymous new-account link attempts per channel and UTC day; survives signup-token pruning.
CREATE TABLE signup_listing_days (
  day TEXT NOT NULL,
  source TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  PRIMARY KEY (day, source)
) STRICT, WITHOUT ROWID;

INSERT INTO schema_version (version) VALUES (49);
