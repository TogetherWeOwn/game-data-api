-- IGDB identifies PlayStation games by concept ID, and PS Plus memberships carry store SKUs.
-- These views map a membership through its concept as well as its SKU. They are new names, so the
-- previous Worker keeps reading verified_subscription_memberships after a rollback.
CREATE INDEX subscription_memberships_concept
  ON subscription_memberships(store_concept_id, region) WHERE store_concept_id IS NOT NULL;

CREATE VIEW mapped_subscription_memberships AS
SELECT membership.*, canonical.id AS game_id, igdb.external_id AS igdb_id
FROM subscription_memberships AS membership
LEFT JOIN game_external_ids AS store
  ON membership.provider <> 'appstore' AND store.provider = membership.provider AND store.external_id = membership.store_id
LEFT JOIN app_store_game_ids AS app
  ON membership.provider = 'appstore' AND app.app_id = membership.store_id AND NOT EXISTS (
    SELECT 1 FROM app_store_game_ids AS competing
    WHERE competing.app_id = app.app_id AND competing.game_id <> app.game_id
  )
LEFT JOIN game_external_ids AS concept
  ON membership.provider = 'psn' AND concept.provider = 'psn' AND concept.external_id = membership.store_concept_id
  -- Sony files some different games under one concept, such as all three TimeSplitters. Editions of
  -- one game share a title ID per console generation (CUSA10237 on PS4, PPSA13428 on PS5), so a
  -- second title ID in a generation means the concept cannot say which game a SKU is.
  AND (
    SELECT count(DISTINCT substr(sibling.store_id, 8, 9)) = count(DISTINCT substr(sibling.store_id, 8, 4))
    FROM subscription_memberships AS sibling
    WHERE sibling.store_concept_id = membership.store_concept_id AND sibling.region = membership.region
      AND sibling.provider = 'psn'
  )
  AND NOT EXISTS (
    SELECT 1 FROM subscription_memberships AS competing
    WHERE competing.provider = 'psn' AND competing.store_id = membership.store_id
      AND competing.region = membership.region AND competing.store_concept_id <> membership.store_concept_id
  )
JOIN games AS identity ON identity.id = coalesce(store.game_id, app.game_id, concept.game_id)
JOIN games AS canonical ON canonical.id = coalesce(identity.merged_into, identity.id)
JOIN game_external_ids AS igdb
  ON igdb.provider = 'igdb' AND igdb.game_id = canonical.id
-- A SKU link and a concept link that name different games leave the membership unmapped.
WHERE store.game_id IS NULL OR concept.game_id IS NULL OR canonical.id = (
  SELECT coalesce(merged_into, id) FROM games WHERE id = concept.game_id
);

CREATE VIEW unmapped_subscription_memberships AS
SELECT membership.* FROM subscription_memberships AS membership
WHERE NOT EXISTS (
  SELECT 1 FROM mapped_subscription_memberships AS mapped
  WHERE mapped.service = membership.service AND mapped.region = membership.region
    AND mapped.platform = membership.platform AND mapped.plan = membership.plan AND mapped.store_id = membership.store_id
);
