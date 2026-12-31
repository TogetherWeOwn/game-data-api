-- The existing mapping keeps its owner. Remember the other IGDB claims so a
-- title match cannot use a disputed store ID as proof of a PC release.
CREATE TABLE pc_store_conflicts (
  game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  PRIMARY KEY (game_id, provider, external_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX pc_store_conflicts_id ON pc_store_conflicts(provider, external_id);
