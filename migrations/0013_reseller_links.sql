-- Reseller links (PRICE-GMG, PRICE-2GAME): IGDB carries no GMG or 2Game ids, so these links come
-- from the stores' own data, matched to catalog games by the Steam app id the reseller lists, else
-- by title (src/stores/catalog-map.ts, src/catalog/resellerlinks.ts). SQLite cannot widen a CHECK
-- in place, so the table is rebuilt.
CREATE TABLE game_external_ids_next (
  provider TEXT NOT NULL CHECK (provider IN ('igdb', 'steam', 'gog', 'epic', 'xbox', 'psn', 'eshop', 'humble', 'fanatical', 'gmg', '2game')),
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
