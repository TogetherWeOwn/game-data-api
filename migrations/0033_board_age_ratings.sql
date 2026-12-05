CREATE TABLE board_rating_jobs (
  game_id TEXT NOT NULL REFERENCES games(id),
  board TEXT NOT NULL CHECK (board IN ('ESRB', 'PEGI', 'USK')),
  steam_id TEXT NOT NULL,
  title TEXT NOT NULL,
  release_at INTEGER NOT NULL,
  interest_until INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  started_at INTEGER,
  lease TEXT UNIQUE,
  lease_until INTEGER,
  checked_at INTEGER,
  facts TEXT CHECK (facts IS NULL OR json_valid(facts)),
  PRIMARY KEY (game_id, board)
) STRICT;

CREATE INDEX board_rating_due ON board_rating_jobs(board, due_at, game_id);

INSERT INTO schema_version (version) VALUES (33);
