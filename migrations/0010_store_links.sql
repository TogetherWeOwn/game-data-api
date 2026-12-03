-- Store-linked providers (PRICE-HUMBLE, PRICE-FANATICAL): IGDB carries no Humble or Fanatical
-- ids, so these links come from the stores' own listings matched to catalog slugs
-- (src/catalog/storelinks.ts). SQLite cannot widen a CHECK in place, so the table is rebuilt.
CREATE TABLE game_external_ids_next (
  provider TEXT NOT NULL CHECK (provider IN ('igdb', 'steam', 'gog', 'epic', 'xbox', 'psn', 'eshop', 'humble', 'fanatical')),
  external_id TEXT NOT NULL,
  game_id TEXT NOT NULL REFERENCES games(id),
  store_game_id TEXT REFERENCES games(id),
  PRIMARY KEY (provider, external_id)
) STRICT, WITHOUT ROWID;

INSERT INTO game_external_ids_next (provider, external_id, game_id, store_game_id)
SELECT provider, external_id, game_id, store_game_id FROM game_external_ids;

DROP TABLE game_external_ids;
ALTER TABLE game_external_ids_next RENAME TO game_external_ids;
CREATE INDEX game_external_ids_game ON game_external_ids(game_id);

-- Store-linked ids point at the slug's own game; catalog reads find them from the canonical game
-- through merged_into (src/catalog/repository.ts), so that lookup needs an index.
CREATE INDEX games_merged_into ON games(merged_into) WHERE merged_into IS NOT NULL;
