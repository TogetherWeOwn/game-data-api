-- Existing links are direct. A direct claim can supersede a derived link without
-- discarding the detail that will be needed if the claim is withdrawn.
ALTER TABLE game_external_ids ADD COLUMN psn_derived INTEGER NOT NULL DEFAULT 0;

-- Old page hashes predate competing claims. Restart only the IGDB cursor, keeping
-- its schedule and backoff. Publish matches when the final page commits.
CREATE TABLE psn_claim_replay (id INTEGER PRIMARY KEY) STRICT;
INSERT INTO psn_claim_replay SELECT 1 WHERE EXISTS (
  SELECT 1 FROM game_external_ids WHERE provider = 'psn'
) OR EXISTS (SELECT 1 FROM catalog_refresh WHERE source = 'igdb' AND cursor <> 0);
UPDATE catalog_refresh SET cursor = 0 WHERE source = 'igdb';

CREATE TABLE psn_product_grids (
  product_id TEXT NOT NULL,
  region TEXT NOT NULL,
  concept_id TEXT,
  title_key TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (product_id, region)
) STRICT, WITHOUT ROWID;

-- Product IDs, unlike concept IDs, are the keys of PSN prices. Keep the latest detail
-- per market even when the catalog has not reached that concept yet.
CREATE TABLE psn_product_concepts (
  product_id TEXT NOT NULL,
  region TEXT NOT NULL,
  concept_id TEXT NOT NULL,
  title_key TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (product_id, region)
) STRICT, WITHOUT ROWID;

CREATE INDEX psn_products_by_concept ON psn_product_concepts(concept_id);

-- game_external_ids keeps the first claimant. A second claim still rules out deriving SKUs.
CREATE TABLE psn_concept_claims (
  game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  concept_id TEXT NOT NULL,
  PRIMARY KEY (game_id, concept_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX psn_claims_by_concept ON psn_concept_claims(concept_id);

-- Compare psnTitleKey with the catalog name as in 0057. A year, edition or sequel
-- in the title still distinguishes releases. Never choose between disagreeing markets.
CREATE VIEW psn_product_matches AS
WITH numerals(roman, digits) AS (
  VALUES ('ii', 2), ('iii', 3), ('iv', 4), ('vi', 6), ('vii', 7), ('viii', 8), ('ix', 9), ('xi', 11), ('xii', 12),
    ('xiii', 13), ('xiv', 14), ('xv', 15), ('xvi', 16), ('xvii', 17), ('xviii', 18), ('xix', 19), ('xx', 20)
)
SELECT product.product_id, game.id AS game_id
FROM psn_product_concepts AS product
CROSS JOIN game_external_ids AS concept ON concept.provider = 'psn' AND concept.external_id = product.concept_id
CROSS JOIN games AS game ON game.id = concept.game_id AND game.merged_into IS NULL
WHERE NOT EXISTS (SELECT 1 FROM psn_claim_replay)
  AND NOT EXISTS (SELECT 1 FROM psn_product_grids AS grid
    WHERE grid.product_id = product.product_id AND (grid.title_key <> product.title_key
      OR grid.concept_id <> product.concept_id))
  AND game.display_source = 'igdb' AND product.title_key <> ''
  AND product.title_key = replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(
    coalesce((
      SELECT substr(game.search_name, 1, length(game.search_name) - length(roman)) || digits FROM numerals
      WHERE game.search_name GLOB '*[^0-9] ' || roman
    ), game.search_name),
    ' ', ''), '''', ''), '‘', ''), '’', ''), ':', ''), ';', ''), '-', ''), '–', ''), '—', ''), '.', ''), ',', ''), '!', ''), '?', '')
  AND EXISTS (SELECT 1 FROM json_each(game.display_metadata, '$.platforms')
    WHERE value IN ('PlayStation 4', 'PlayStation 5'))
  AND EXISTS (SELECT 1 FROM psn_concept_claims AS owner
    WHERE owner.concept_id = product.concept_id AND owner.game_id = game.id)
  AND NOT EXISTS (SELECT 1 FROM psn_concept_claims AS other
    WHERE other.concept_id = product.concept_id AND other.game_id <> game.id)
  AND NOT EXISTS (SELECT 1 FROM psn_product_concepts AS other
    WHERE other.product_id = product.product_id
      AND (other.concept_id <> product.concept_id OR other.title_key <> product.title_key));
