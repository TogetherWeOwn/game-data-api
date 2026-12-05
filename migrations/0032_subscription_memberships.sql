-- Each accepted observation replaces one service's US snapshot in a D1 batch.
CREATE TABLE subscription_refreshes (
  service TEXT NOT NULL,
  region TEXT NOT NULL,
  slot INTEGER NOT NULL,
  run_token TEXT NOT NULL,
  counts TEXT NOT NULL CHECK (json_valid(counts)),
  last_verified INTEGER NOT NULL,
  pending_digest TEXT,
  pending_at INTEGER,
  pending_slot INTEGER,
  PRIMARY KEY (service, region)
) STRICT, WITHOUT ROWID;

CREATE TABLE subscription_memberships (
  service TEXT NOT NULL,
  region TEXT NOT NULL,
  platform TEXT NOT NULL,
  plan TEXT NOT NULL,
  provider TEXT NOT NULL,
  store_id TEXT NOT NULL,
  source_url TEXT NOT NULL,
  store_concept_id TEXT,
  streaming_supported INTEGER CHECK (streaming_supported IN (0, 1)),
  first_seen INTEGER NOT NULL,
  last_verified INTEGER NOT NULL,
  slot INTEGER NOT NULL,
  PRIMARY KEY (service, region, platform, plan, store_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX subscription_memberships_store_id ON subscription_memberships(provider, store_id, region);

-- Resolve current mappings on read. A corrected or withdrawn catalog link takes effect without
-- waiting for another storefront refresh. A store-only placeholder cannot appear in the TWO catalog.
CREATE VIEW verified_subscription_memberships AS
SELECT membership.*, canonical.id AS game_id, igdb.external_id AS igdb_id
FROM subscription_memberships AS membership
JOIN game_external_ids AS store
  ON store.provider = membership.provider AND store.external_id = membership.store_id
JOIN games AS identity ON identity.id = store.game_id
JOIN games AS canonical ON canonical.id = coalesce(identity.merged_into, identity.id)
JOIN game_external_ids AS igdb
  ON igdb.provider = 'igdb' AND igdb.game_id = canonical.id;

CREATE VIEW unmatched_subscription_memberships AS
SELECT membership.* FROM subscription_memberships AS membership
WHERE NOT EXISTS (
  SELECT 1 FROM verified_subscription_memberships AS verified
  WHERE verified.service = membership.service AND verified.region = membership.region
    AND verified.platform = membership.platform AND verified.plan = membership.plan AND verified.store_id = membership.store_id
);

-- Give the App Store ID importer a first pass at launch, preserving in-progress and retry state.
UPDATE catalog_refresh SET next_at = 0 WHERE source = 'igdb' AND cursor = 0 AND failures = 0;

INSERT INTO schema_version (version) VALUES (32);
