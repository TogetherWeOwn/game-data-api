-- contract: rebuilds job_lease under the same name and columns, so every released Worker uses it unchanged.
-- A TEXT primary key on a rowid table is a second b-tree, so each new lease wrote two rows. This stores it once.
CREATE TABLE job_lease_next (
  name TEXT PRIMARY KEY,
  leased_until INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

INSERT INTO job_lease_next (name, leased_until) SELECT name, leased_until FROM job_lease;

DROP TABLE job_lease;

ALTER TABLE job_lease_next RENAME TO job_lease;
