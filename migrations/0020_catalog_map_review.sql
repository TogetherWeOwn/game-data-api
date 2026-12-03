-- Store products a listing link left unmapped because their best evidence names several catalog
-- games (GDA-MAP). Nothing here is a link: rows are a review list, and the candidates a decision
-- may choose among. A row is rewritten only when its title or candidates change, and deleted once
-- the product maps or names no game.
CREATE TABLE catalog_map_review (
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  -- JSON array of catalog game ids, sorted.
  candidates TEXT NOT NULL CHECK (json_valid(candidates) AND json_type(candidates) = 'array'),
  -- When the listing read that last changed this row was fetched.
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (provider, external_id)
) STRICT, WITHOUT ROWID;

INSERT INTO schema_version (version) VALUES (20);
