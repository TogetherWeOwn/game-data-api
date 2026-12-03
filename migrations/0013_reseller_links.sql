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

-- When each reseller product's link was last changed from (an observation time): a delayed older
-- listing read or slug read cannot undo a link, or an unlink, a newer one made.
CREATE TABLE reseller_link_judged (
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  judged_at INTEGER NOT NULL,
  PRIMARY KEY (provider, external_id)
) STRICT, WITHOUT ROWID;

-- When a slug redirect last found a product's page gone: a delayed older read cannot bring its
-- slug back.
CREATE TABLE store_product_slug_gone (
  store TEXT NOT NULL,
  product_id TEXT NOT NULL,
  gone_at INTEGER NOT NULL,
  PRIMARY KEY (store, product_id)
) STRICT, WITHOUT ROWID;

INSERT INTO schema_version (version) VALUES (13);
