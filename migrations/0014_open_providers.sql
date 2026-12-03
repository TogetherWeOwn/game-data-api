-- Store batches (STORES-A..D) add many providers. Each used to need its own table rebuild to widen
-- the provider list, so the CHECK now holds only the id format; `PROVIDERS` in
-- src/catalog/model.ts is the allowlist, and every write goes through it. SQLite cannot change a
-- CHECK in place, so the table is rebuilt once more.
CREATE TABLE game_external_ids_next (
  provider TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 32 AND provider NOT GLOB '*[^a-z0-9]*' AND instr(provider, char(0)) = 0),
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

INSERT INTO schema_version (version) VALUES (14);
