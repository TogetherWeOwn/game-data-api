import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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

// Run the actual CI step against a local origin so the fetch and base selection are exercised.
function workflow(cwd, event, before = "") {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = ci.split("  migration-safety:\n")[1].split(/^  \w/m)[0];
  assert.ok(job.includes("BEFORE_SHA: ${{ github.event.before }}"));
  const run = job.split("run: |\n")[1];
  mkdirSync(join(cwd, "scripts"));
  for (const file of ["check-migration-safety.mjs", "rollback-safety.mjs"]) {
    copyFileSync(new URL(file, import.meta.url), join(cwd, "scripts", file));
  }
  return spawnSync("bash", ["-e", "-c", run], {
    cwd,
    env: { ...withoutGitEnv(process.env), GITHUB_EVENT_NAME: event, BEFORE_SHA: before },
    encoding: "utf8",
  });
}

function pushFixture(t) {
  const { repo, git, write, commit } = fixture(t);
  write("original", "CREATE TABLE t(a);");
  commit();
  const before = git("rev-parse", "HEAD").toString().trim();
  function checkPush() {
    const shallow = join(repo, "shallow");
    git("clone", "-q", "--no-local", "--depth=2", repo, shallow);
    assert.throws(() => git("-C", shallow, "cat-file", "-e", before));
    return workflow(shallow, "push", before);
  }
  return { repo, write, commit, checkPush };
}

test("a push checks edits before an unrelated commit", (t) => {
  const { repo, write, commit, checkPush } = pushFixture(t);
  write("original", "CREATE TABLE t(b);");
  commit();
  writeFileSync(join(repo, "README"), "unrelated");
  commit();
  const result = checkPush();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /original\.sql: .*new migration/);
});

test("a push may revise its own addition", (t) => {
  const { write, commit, checkPush } = pushFixture(t);
  write("new", "CREATE TABLE u(a);");
  commit();
  write("new", "CREATE TABLE u(b);");
  commit();
  const result = checkPush();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Checked 1 /);
});

test("a push without a usable before commit fails closed", (t) => {
  const { repo, git, write, commit } = fixture(t);
  write("original", "SELECT 1;");
  commit();
  git("commit", "-q", "--allow-empty", "-m", "unrelated");
  for (const before of [
    "",
    "HEAD",
    "0".repeat(40),
    "f".repeat(40),
    git("rev-parse", "HEAD^{tree}").toString().trim(),
  ]) {
    const shallow = join(repo, "clone-" + before);
    git("clone", "-q", "--no-local", "--depth=2", repo, shallow);
    assert.equal(workflow(shallow, "push", before).status, 1);
  }
});

test("large committed blobs support additions and documentation but still detect SQL edits", (t) => {
  const { git, write, commit, check } = fixture(t);
  git("commit", "-q", "--allow-empty", "-m", "base");
  const sql = "SELECT 1;\n".repeat(108_000);
  write("large", sql);
  commit();
  const added = check();
  assert.equal(added.status, 0, added.stderr);
  write("large", "-- header\n" + sql);
  commit();
  const docs = check();
  assert.equal(docs.status, 0, docs.stderr);
  write("large", sql + "SELECT 2;");
  commit();
  const changed = check();
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /large\.sql: .*new migration/);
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
  const pr = workflow(shallow, "pull_request");
  assert.equal(pr.status, 1, pr.stdout);
  assert.match(pr.stderr, /original\.sql: .*new migration/);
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
    view: ["CREATE VIEW v AS SELECT 1+2;", "CREATE VIEW v AS SELECT 1 + 2;"],
    ctas: ["CREATE TABLE c AS SELECT 1+2;", "CREATE TABLE c AS SELECT 1/*x*/+2;"],
    affinity: ["CREATE TABLE t(v VARCHAR(8));", "CREATE TABLE t(v VARCHAR/*INT*/(8));"],
    hex: ["SELECT 0x1 IS 1;", "SELECT 0x1IS 1;"],
    unfinished: ["SELECT 1;", "SELECT 1; /*"],
    nul: ["SELECT 1;", "-- docs\0\nSELECT 1;"],
    suffix: ["SELECT $x(a;/**/b);", "SELECT $x(a;b);"],
    quotedBoundary: ["SELECT 'x; -- doc';", "SELECT 'x; -- edit';"],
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
  write("incomplete", "SELECT 1; /* unfinished");
  write("unsafe", "DROP TABLE u;");
  write("row", "-- contract: release 5\nINSERT INTO schema_version VALUES(2);");
  commit();
  const result = check();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /incomplete\.sql: .*unterminated/);
  assert.match(result.stderr, /migrations\/unsafe\.sql: drops the table u/);
  assert.match(result.stderr, /migrations\/row\.sql: drop "INSERT INTO schema_version"/);
  assert.doesNotMatch(result.stderr, /old\.sql/);
});

test("BOM, headers and documentation between statements may change", (t) => {
  const { write, commit, check } = fixture(t);
  const sql = "SELECT 'a; /*', [a;b], \"x;--\";";
  write("docs", "\ufeff-- old\n" + sql + " /* old */ SELECT 2;");
  write("plain", sql);
  commit();
  write("docs", "\ufeff/* revised */\n" + sql + "\n-- new\nSELECT 2; /* end */");
  write("plain", "\ufeff-- header\n" + sql);
  commit();
  const result = check();
  assert.equal(result.status, 0, result.stderr);
});

test("committed trigger bodies retain comments and whitespace between steps", (t) => {
  const { write, commit, check } = fixture(t);
  const sql = `CREATE TABLE t(a);
CREATE /* header */ TEMP TRIGGER copy AFTER INSERT ON t BEGIN
  SELECT CASE WHEN NEW.a IS NULL THEN 0 ELSE NEW.a END;
  /* second step */ SELECT 'END;';
END;`;
  write("trigger_comment", sql);
  write("trigger_indent", sql);
  commit();
  write("trigger_comment", sql.replace("second step", "edited step"));
  write("trigger_indent", sql.replace("  /* second", "    /* second"));
  commit();
  const result = check();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /trigger_comment\.sql: keep SQL intact/);
  assert.match(result.stderr, /trigger_indent\.sql: keep SQL intact/);
});

test("documentation outside a complete trigger can change", (t) => {
  const { write, commit, check } = fixture(t);
  const trigger = `CREATE TRIGGER copy AFTER INSERT ON t BEGIN
  SELECT CASE WHEN NEW.a IS NULL THEN 0 ELSE NEW.a END;
  SELECT 'END;';
  /* before END */ END /* before terminator */;
`;
  write("trigger_docs", `CREATE TABLE t(a); -- old\n${trigger}/* old */ SELECT 1;`);
  commit();
  write("trigger_docs", `CREATE TABLE t(a); /* new */\n${trigger}-- new\nSELECT 1;`);
  commit();
  const result = check();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Checked 1 /);
});

test("a dollar sign inside a bare identifier is allowed before parentheses", (t) => {
  const { write, commit, check } = fixture(t);
  const sql = "CREATE TABLE sales$archive(id INTEGER);";
  write("dollar", sql);
  commit();
  write("dollar", "-- table documentation\n" + sql);
  commit();
  const result = check();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Checked 1 /);
});

test("symlinked migrations are rejected", (t) => {
  const { repo, write, commit, check } = fixture(t);
  write("0001_init", "CREATE TABLE base(id INTEGER);\n");
  commit();
  writeFileSync(join(repo, "unsafe.sql"), "DROP TABLE old_table;\n");
  symlinkSync("../unsafe.sql", join(repo, "migrations/0002_link.sql"));
  commit();
  const result = check();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /0002_link\.sql: migrations must be regular files/);
});

test("comment-only edits on legacy destructive migrations pass", (t) => {
  const { write, commit, check } = fixture(t);
  write("legacy_drop", "DROP TABLE old_table;\n");
  commit();
  write("legacy_drop", "-- historical note\nDROP TABLE old_table;\n");
  commit();
  const result = check();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Checked 1 /);
});
