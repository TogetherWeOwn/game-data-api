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

function fixture(t) {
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
  const check = (cwd = repo, ...args) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./check-migration-safety.mjs", import.meta.url)), ...args],
      { cwd, env, encoding: "utf8" },
    );
  git("init", "-q", "-b", "main");
  mkdirSync(join(repo, "migrations"));
  const write = (name, sql) => writeFileSync(join(repo, "migrations", name + ".sql"), sql);
  return { repo, git, commit, check, write };
}

test("changed and renamed migrations still report unsafe drops", (t) => {
  const { repo, git, commit, check } = fixture(t);
  const pending = `-- ${"what this migration is for ".repeat(8)}\nCREATE TABLE later (a TEXT);\nINSERT INTO schema_version (version) VALUES (2);\n`;
  const unsafe = `${pending}ALTER TABLE t DROP COLUMN c;\n`;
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

test("the depth-2 merge checks committed SQL against the first parent and needs that base", (t) => {
  const { repo, git, write, commit, check } = fixture(t);
  const sql = "CREATE TABLE t(a TEXT);";
  write("original", sql);
  commit();
  const missing = check();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /HEAD\^1/);
  git("commit", "-q", "--allow-empty", "-m", "base");
  git("checkout", "-qb", "feature");
  write("original", sql + " ALTER TABLE t ADD COLUMN b TEXT;");
  commit();
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "feature", "-m", "merge");
  const shallow = join(repo, "shallow");
  git("clone", "-q", "--no-local", "--depth=2", repo, shallow);
  // The working copy hides the edit. Only the merge tree differs from main.
  writeFileSync(join(shallow, "migrations/original.sql"), sql);
  const result = check(shallow);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /migrations\/original\.sql: .*new migration/);
  assert.equal(check(shallow, "HEAD^2").status, 0);
  const unavailable = check(shallow, "HEAD^1^1");
  assert.equal(unavailable.status, 1);
  assert.match(unavailable.stderr, /HEAD\^1\^1/);
});

test("deleting or renaming an existing migration loses its original path", (t) => {
  const { git, write, commit, check } = fixture(t);
  write("gone", "CREATE TABLE t(a);");
  write("old", "CREATE TABLE u(a);");
  commit();
  git("rm", "-q", "migrations/gone.sql");
  git("mv", "migrations/old.sql", "migrations/new.sql");
  commit();
  const result = check();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /migrations\/gone\.sql: .*new migration/);
  assert.match(result.stderr, /migrations\/old\.sql: .*new migration/);
});

test("SQL edits on main are refused even with a contract note", (t) => {
  const { write, commit, check } = fixture(t);
  const note = "-- contract: release 5 stopped reading t\n";
  const cases = {
    empty: ["SELECT 1;", ""],
    commented: ["DELETE FROM t;", "/* DELETE FROM t; */"],
    drop: ["SELECT 1; DROP TABLE t;", "SELECT 1;"],
    backfill: ["UPDATE t SET a=1; SELECT 1;", "SELECT 1;"],
    noted: [note + "DROP TABLE t;", note + "DROP TABLE u;"],
    literal: ["SELECT 'it''s -- a  b';", "SELECT 'it''s -- a b';"],
    block: ["SELECT '/*a*/';", "SELECT '/*b*/';"],
    quoted: ['SELECT "a""b  c";', 'SELECT "a""b c";'],
    brackets: ["SELECT [a--b];", "SELECT [a--c];"],
    backticks: ["SELECT `a``/*b*/`;", "SELECT `a``/*c*/`;"],
    quoting: ["SELECT 'x';", 'SELECT "x";'],
    statement: ["SELECT 1; SELECT 2;", "SELECT 1 SELECT 2;"],
    tokens: ["SELECT a/**/b;", "SELECT ab;"],
    number: ["SELECT 1/**/FROM t;", "SELECT 1FROM t;"],
    blob: ["SELECT x'12';", "SELECT x '12';"],
    parameter: ["SELECT :value;", "SELECT : value;"],
    operator: ["SELECT a || b;", "SELECT a | | b;"],
    minus: ["SELECT 1- -2;", "SELECT 1--2;"],
  };
  for (const [name, [before]] of Object.entries(cases)) write(name, before);
  commit();
  for (const [name, [, after]] of Object.entries(cases)) write(name, after);
  commit();
  const result = check();
  assert.equal(result.status, 1, result.stdout);
  for (const name of Object.keys(cases)) {
    assert.ok(result.stderr.includes(`migrations/${name}.sql: `), name);
  }
});

test("comment edits leave historical SQL alone and new files still get both checks", (t) => {
  const { write, commit, check } = fixture(t);
  const sql = "DROP TABLE t; INSERT INTO schema_version VALUES(1); SELECT '/*--*/;' AS [a--b];";
  write("old", "-- old\n" + sql);
  commit();
  write("old", "/* new\nheader */ " + sql.replace("TABLE t", "TABLE/**/t") + "-- end");
  write("expand", "CREATE TABLE u(a);");
  write("contract", "-- contract: release 5 stopped reading v\nDROP TABLE v;");
  commit();
  const clean = check();
  assert.equal(clean.status, 0, clean.stderr);
  write("unsafe", "DROP TABLE u;");
  write("row", "-- contract: release 5\nINSERT INTO schema_version VALUES(2);");
  commit();
  const result = check();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /migrations\/unsafe\.sql: drops the table u/);
  assert.match(result.stderr, /migrations\/row\.sql: drop "INSERT INTO schema_version"/);
  assert.doesNotMatch(result.stderr, /old\.sql/);
});
