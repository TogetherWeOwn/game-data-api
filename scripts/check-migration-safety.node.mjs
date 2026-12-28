import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  contractChanges,
  hasContractNote,
  insertsSchemaVersion,
  problems,
  versionRows,
} from "./check-migration-safety.mjs";
import { withoutGitEnv } from "./without-git-env.mjs";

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

test("a new migration may not insert a schema_version row", () => {
  for (const sql of [
    "INSERT INTO schema_version (version) VALUES (52);",
    'CREATE TABLE t (a TEXT);\ninsert or ignore into "schema_version" (version) VALUES (52);',
  ]) {
    assert.equal(insertsSchemaVersion(sql), true, sql);
  }
  for (const sql of [
    "CREATE TABLE t (a TEXT);",
    "-- INSERT INTO schema_version (version) VALUES (52);\nCREATE TABLE t (a TEXT);",
    "INSERT INTO schema_versions (version) VALUES (52);",
  ]) {
    assert.equal(insertsSchemaVersion(sql), false, sql);
  }
  const files = {
    "migrations/1.sql": "CREATE TABLE t (a TEXT);",
    "migrations/2.sql":
      "-- contract: no code reads t.c since release 5\nALTER TABLE t DROP COLUMN c;\nINSERT INTO schema_version (version) VALUES (2);",
  };
  const [only, ...rest] = versionRows(Object.keys(files), (file) => files[file]);
  assert.match(only ?? "", /^migrations\/2\.sql: drop "INSERT INTO schema_version"/);
  assert.deepEqual(rest, []);
});

test("a changed or renamed migration is checked like a new one", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "migration-safety-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const env = withoutGitEnv(process.env);
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args],
      { cwd: repo, env },
    );
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "change");
  };
  const check = () =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./check-migration-safety.mjs", import.meta.url))],
      { cwd: repo, env, encoding: "utf8" },
    );
  const pending = `-- ${"what this migration is for ".repeat(8)}\nCREATE TABLE later (a TEXT);\nINSERT INTO schema_version (version) VALUES (2);\n`;
  const unsafe = `${pending}ALTER TABLE t DROP COLUMN c;\n`;
  git("init", "-q");
  mkdirSync(join(repo, "migrations"));
  writeFileSync(join(repo, "migrations/0002_later.sql"), pending);
  commit();

  writeFileSync(join(repo, "migrations/0002_later.sql"), unsafe);
  commit();
  const edited = check();
  assert.equal(edited.status, 1, edited.stdout);
  assert.match(edited.stderr, /migrations\/0002_later\.sql: drops a column of t/);
  assert.doesNotMatch(edited.stderr, /schema_version/);

  git("reset", "-q", "--hard", "HEAD^");
  renameSync(join(repo, "migrations/0002_later.sql"), join(repo, "migrations/0003_later.sql"));
  writeFileSync(join(repo, "migrations/0003_later.sql"), unsafe);
  commit();
  const renamed = check();
  assert.equal(renamed.status, 1, renamed.stdout);
  assert.match(renamed.stderr, /migrations\/0003_later\.sql: drops a column of t/);
});
