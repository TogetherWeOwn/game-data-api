CREATE TABLE schema_version (
  version INTEGER PRIMARY KEY CHECK (version > 0)
) STRICT;

INSERT INTO schema_version (version) VALUES (1);
