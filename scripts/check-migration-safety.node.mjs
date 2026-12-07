import assert from "node:assert/strict";
import { test } from "node:test";
import { contractChanges, hasContractNote, problems } from "./check-migration-safety.mjs";

test("expand-only migrations pass", () => {
  for (const sql of [
    "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL);",
    "ALTER TABLE accounts ADD COLUMN source TEXT;",
    "ALTER TABLE accounts ADD COLUMN flag INTEGER NOT NULL DEFAULT 0;",
    "CREATE INDEX i ON t (name) WHERE name IS NOT NULL;",
    "CREATE TABLE t (id INTEGER); ALTER TABLE t ADD COLUMN c TEXT NOT NULL DEFAULT '';",
    "CREATE TABLE tmp_next (a TEXT); DROP TABLE tmp_next;",
    "DROP INDEX i; DROP TRIGGER g; DROP VIEW v;",
  ]) {
    assert.deepEqual(contractChanges(sql), [], sql);
  }
});

test("removing or tightening an existing shape is a contract change", () => {
  const cases = {
    "DROP TABLE t;": /drops the table t/,
    "DROP TABLE IF EXISTS t;": /drops the table t/,
    "ALTER TABLE t DROP COLUMN c;": /drops a column of t/,
    "ALTER TABLE t RENAME TO u;": /renames t/,
    "ALTER TABLE t RENAME COLUMN a TO b;": /renames t/,
    "ALTER TABLE t ADD COLUMN c TEXT NOT NULL;": /NOT NULL column without a default to t/,
    "-- DROP TABLE x;\nALTER TABLE t DROP COLUMN c; -- trailing": /drops a column of t/,
  };
  for (const [sql, reason] of Object.entries(cases)) {
    const [first] = contractChanges(sql);
    assert.match(first ?? "", reason, sql);
  }
});

test("a table the same migration creates may be rebuilt freely", () => {
  assert.deepEqual(
    contractChanges(
      "CREATE TABLE t_next (a TEXT); ALTER TABLE t_next RENAME TO u; ALTER TABLE t_next ADD COLUMN b TEXT NOT NULL;",
    ),
    [],
  );
});

test("a contract note must say what stopped using the shape", () => {
  assert.equal(
    hasContractNote(
      "-- contract: nothing reads price_old since the 2026-12-01 release\nDROP TABLE price_old;",
    ),
    true,
  );
  assert.equal(hasContractNote("-- contract:\nDROP TABLE price_old;"), false);
  assert.equal(hasContractNote("DROP TABLE price_old;"), false);
});

test("problems names each unsafe migration unless it carries a contract note", () => {
  const files = {
    "migrations/1.sql": "ALTER TABLE t ADD COLUMN c TEXT;",
    "migrations/2.sql": "ALTER TABLE t DROP COLUMN c;",
    "migrations/3.sql":
      "-- contract: no code reads t.c since release 5\nALTER TABLE t DROP COLUMN c;",
  };
  assert.deepEqual(
    problems(Object.keys(files), (file) => files[file]),
    ["migrations/2.sql: drops a column of t"],
  );
});
