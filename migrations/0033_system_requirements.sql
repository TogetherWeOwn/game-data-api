CREATE TABLE steam_system_requirements (
  app_id TEXT PRIMARY KEY,
  attempted_at INTEGER NOT NULL,
  checked_at INTEGER,
  facts TEXT CHECK (facts IS NULL OR (json_valid(facts) AND json_type(facts) = 'array')),
  CHECK ((checked_at IS NULL) = (facts IS NULL))
) STRICT, WITHOUT ROWID;

CREATE INDEX steam_system_requirements_attempted ON steam_system_requirements(attempted_at);

INSERT INTO schema_version (version) VALUES (33);
