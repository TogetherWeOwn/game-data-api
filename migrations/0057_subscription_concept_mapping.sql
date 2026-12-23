-- IGDB mostly identifies PlayStation games by concept ID, and PS Plus memberships carry store SKUs.
-- One concept can hold several editions of a game, or different games, so the concept link counts
-- only when PlayStation's title for the SKU is also the game's title.
-- The views have new names, so the previous Worker keeps reading verified_subscription_memberships
-- after a rollback.

-- PlayStation's title for the SKU as psnTitleKey (src/subscriptions/sources.ts) writes it.
ALTER TABLE subscription_memberships ADD COLUMN title_key TEXT;

CREATE INDEX subscription_memberships_concept
  ON subscription_memberships(store_concept_id, region) WHERE store_concept_id IS NOT NULL;

CREATE VIEW mapped_subscription_memberships AS
WITH numerals(roman, digits) AS (
  VALUES ('ii', 2), ('iii', 3), ('iv', 4), ('vi', 6), ('vii', 7), ('viii', 8), ('ix', 9), ('xi', 11), ('xii', 12),
    ('xiii', 13), ('xiv', 14), ('xv', 15), ('xvi', 16), ('xvii', 17), ('xviii', 18), ('xix', 19), ('xx', 20)
)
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
LEFT JOIN games AS titled
  ON titled.id = (SELECT coalesce(merged_into, id) FROM games WHERE id = concept.game_id)
  -- The same steps as psnTitleKey: a final Roman numeral becomes digits, then punctuation goes.
  AND membership.title_key = replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(
    coalesce((
      SELECT substr(titled.search_name, 1, length(titled.search_name) - length(roman)) || digits FROM numerals
      WHERE titled.search_name GLOB '*[^0-9] ' || roman
    ), titled.search_name),
    ' ', ''), '''', ''), '‘', ''), '’', ''), ':', ''), ';', ''), '-', ''), '–', ''), '—', ''), '.', ''), ',', ''), '!', ''), '?', '')
  AND NOT EXISTS (
    SELECT 1 FROM subscription_memberships AS competing
    WHERE competing.provider = 'psn' AND competing.store_id = membership.store_id
      AND competing.region = membership.region AND competing.store_concept_id <> membership.store_concept_id
  )
JOIN games AS identity ON identity.id = coalesce(store.game_id, app.game_id, titled.id)
JOIN games AS canonical ON canonical.id = coalesce(identity.merged_into, identity.id)
JOIN game_external_ids AS igdb
  ON igdb.provider = 'igdb' AND igdb.game_id = canonical.id
-- A SKU link and a title-checked concept link that name different games leave the SKU unmapped.
WHERE store.game_id IS NULL OR titled.id IS NULL OR canonical.id = titled.id;

CREATE VIEW unmapped_subscription_memberships AS
SELECT membership.* FROM subscription_memberships AS membership
WHERE NOT EXISTS (
  SELECT 1 FROM mapped_subscription_memberships AS mapped
  WHERE mapped.service = membership.service AND mapped.region = membership.region
    AND mapped.platform = membership.platform AND mapped.plan = membership.plan AND mapped.store_id = membership.store_id
);
