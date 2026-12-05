CREATE TABLE sale_opening_signups (
  starts_at INTEGER PRIMARY KEY,
  ends_at INTEGER NOT NULL CHECK (ends_at > starts_at),
  tracking_started_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0)
) STRICT;

INSERT INTO sale_opening_signups (starts_at, ends_at)
VALUES (unixepoch('2026-12-17T18:00:00Z') * 1000, unixepoch('2026-12-18T00:00:00Z') * 1000);

INSERT INTO schema_version (version) VALUES (47);
