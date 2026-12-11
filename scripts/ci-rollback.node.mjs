import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  assessRollback,
  classifyMigration,
  durableObjectTags,
  healthGate,
  parseJsonc,
  restoredSecrets,
  selectVersions,
  splitStatements,
  versionVar,
} from "./rollback-safety.mjs";

const here = (file) => fileURLToPath(new URL(file, import.meta.url));
const verdict = (sql) => classifyMigration(sql).verdict;
const A = "a".repeat(40);
const B = "b".repeat(40);
const VERSION_A = "11111111-1111-4111-8111-111111111111";
const VERSION_B = "22222222-2222-4222-8222-222222222222";

test("migrations that only add are additive", () => {
  assert.equal(
    verdict("CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, name TEXT);"),
    "additive",
  );
  assert.equal(
    verdict(
      "CREATE TABLE t (id INTEGER); CREATE UNIQUE INDEX t_id ON t (id); CREATE INDEX t_name ON t (id);",
    ),
    "additive",
  );
  assert.equal(
    verdict("ALTER TABLE accounts ADD COLUMN source TEXT CHECK (length(source) BETWEEN 2 AND 32);"),
    "additive",
  );
  assert.equal(
    verdict("ALTER TABLE accounts ADD COLUMN flag INTEGER NOT NULL DEFAULT 0;"),
    "additive",
  );
  assert.equal(verdict("CREATE VIEW v AS SELECT 1 AS one;"), "additive");
  assert.equal(
    verdict(
      "-- note; with a semicolon\nINSERT INTO schema_version (version) VALUES (51);\n/* x; y */",
    ),
    "additive",
  );
  assert.equal(
    verdict(
      "CREATE TABLE t (a TEXT); INSERT OR IGNORE INTO t (a) VALUES ('a;b -- not a comment');",
    ),
    "additive",
  );
});

test("a newer destructive migration is destructive", () => {
  for (const sql of [
    "DROP TABLE t;",
    "ALTER TABLE t DROP COLUMN c;",
    "ALTER TABLE t RENAME TO u;",
    "ALTER TABLE t RENAME COLUMN a TO b;",
    "ALTER TABLE t ADD COLUMN c TEXT NOT NULL;",
    "UPDATE t SET a = 1;",
    "DELETE FROM t;",
    "INSERT OR REPLACE INTO t (a) VALUES (1);",
    "INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET a = 2;",
    "CREATE UNIQUE INDEX t_a ON existing_table (a);",
    "CREATE TRIGGER x AFTER INSERT ON t BEGIN UPDATE t SET a = 1; END;",
    "CREATE TABLE u (a); DROP TABLE t;",
  ]) {
    assert.equal(verdict(sql), "destructive", sql);
  }
});

test("rows inserted into a table that already existed are unknown", () => {
  assert.equal(verdict("INSERT INTO catalog_refresh (source) VALUES ('new');"), "unknown");
  assert.equal(verdict("INSERT OR IGNORE INTO existing_table (a) VALUES (1);"), "unknown");
  assert.equal(verdict("INSERT INTO schema_version (version) VALUES (51);"), "additive");
});

test("a migration that cannot be read with certainty is unknown", () => {
  for (const sql of [
    undefined,
    "",
    "  \n-- only a comment\n",
    "PRAGMA foreign_keys = OFF;",
    "WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x;",
    "VACUUM;",
  ]) {
    assert.equal(verdict(sql), "unknown", String(sql));
  }
  assert.equal(verdict("CREATE TABLE t (a); PRAGMA foreign_keys = OFF;"), "unknown");
  assert.equal(verdict("DROP TABLE t; PRAGMA foreign_keys = OFF;"), "destructive");
});

test("a trigger body is one statement and its inner semicolons do not split it", () => {
  const statements = splitStatements(
    "CREATE TRIGGER x AFTER INSERT ON t BEGIN INSERT INTO a VALUES (1); INSERT INTO b VALUES (2); END; CREATE TABLE z (a);",
  );
  assert.equal(statements.length, 2);
  assert.match(statements[0], /^CREATE TRIGGER x .* END$/);
});

test("every migration in the repo classifies without a crash", () => {
  const directory = here("../migrations");
  const names = readdirSync(directory).filter((file) => file.endsWith(".sql"));
  assert.ok(names.length > 40);
  for (const migration of names) {
    const { verdict: result } = classifyMigration(readFileSync(join(directory, migration), "utf8"));
    assert.ok(["additive", "destructive", "unknown"].includes(result), migration);
  }
  assert.equal(
    verdict(readFileSync(join(directory, "0050_listing_signup_source.sql"), "utf8")),
    "additive",
  );
  assert.equal(
    verdict(readFileSync(join(directory, "0041_steam_export_regular_price_drops.sql"), "utf8")),
    "destructive",
  );
});

test("Durable Object tags come from the environment block of wrangler.jsonc", () => {
  const text = readFileSync(here("../wrangler.jsonc"), "utf8");
  assert.deepEqual(durableObjectTags(text, "staging"), ["v1", "v2"]);
  assert.deepEqual(durableObjectTags(text, "production"), ["v1", "v2"]);
  assert.equal(durableObjectTags(text, "nowhere"), null);
  assert.equal(durableObjectTags("{ not json", "staging"), null);
  assert.deepEqual(parseJsonc('{ "a": "x // not a comment", /* c */ "b": [1, 2,], // tail\n}'), {
    a: "x // not a comment",
    b: [1, 2],
  });
});

test("the live and previous versions come from the deployment history", () => {
  const deployment = (id, created, ...versions) => ({
    id,
    created_on: created,
    versions: versions.map(([version_id, percentage]) => ({ version_id, percentage })),
  });
  const history = [
    deployment("d1", "2026-12-01T00:00:00Z", ["v1", 100]),
    deployment("d3", "2026-12-03T00:00:00Z", ["v3", 100]),
    deployment("d2", "2026-12-02T00:00:00Z", ["v2", 100]),
  ];
  assert.deepEqual(selectVersions(history).current.versionId, "v3");
  assert.deepEqual(selectVersions(history).previous.versionId, "v2");
  const again = [...history, deployment("d4", "2026-12-04T00:00:00Z", ["v3", 100])];
  assert.equal(selectVersions(again).previous.versionId, "v2");
  assert.equal(
    selectVersions([deployment("d1", "2026-12-01T00:00:00Z", ["v1", 100])]).previous,
    null,
  );
  assert.equal(
    selectVersions([deployment("d2", "2026-12-02T00:00:00Z", ["v2", 50], ["v1", 50])]).split,
    true,
  );
  assert.equal(selectVersions([]).current, null);
  const reruns = [
    deployment("d1", "2026-12-01T00:00:00Z", ["v1", 100]),
    deployment("d2", "2026-12-02T00:00:00Z", ["v2", 100]),
    deployment("d3", "2026-12-03T00:00:00Z", ["v3", 100]),
    deployment("d4", "2026-12-04T00:00:00Z", ["v2", 100]),
  ];
  assert.deepEqual(
    selectVersions(reruns).earlier.map((v) => v.versionId),
    ["v3", "v1"],
  );
  assert.equal(
    versionVar(
      {
        resources: {
          bindings: [
            { type: "plain_text", name: "BUILD_COMMIT", text: A },
            { type: "secret_text", name: "X" },
          ],
        },
      },
      "BUILD_COMMIT",
    ),
    A,
  );
  assert.equal(
    versionVar(
      { resources: { bindings: [{ type: "secret_text", name: "BUILD_COMMIT" }] } },
      "BUILD_COMMIT",
    ),
    undefined,
  );
});

const safe = () => ({
  environment: "staging",
  current: { versionId: VERSION_B, commit: B, tags: ["v1", "v2"] },
  target: { versionId: VERSION_A, commit: A, tags: ["v1", "v2"] },
  healthCommit: B,
  targetMigrations: ["0001_a.sql", "0002_b.sql"],
  appliedMigrations: ["0001_a.sql", "0002_b.sql"],
  migrationSql: {},
  replica: { configured: "auto", actual: "auto" },
});
const codes = (result) => result.refusals.map((r) => r.code);

test("a rollback with nothing newer in the database is allowed", () => {
  const result = assessRollback(safe());
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
});

test("newer additive migrations are allowed under the target", () => {
  const input = {
    ...safe(),
    appliedMigrations: ["0001_a.sql", "0002_b.sql", "0003_c.sql"],
    migrationSql: { "0003_c.sql": "CREATE TABLE c (id INTEGER); ALTER TABLE a ADD COLUMN x TEXT;" },
  };
  const result = assessRollback(input);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.deepEqual(
    result.newer.map((m) => m.verdict),
    ["additive"],
  );
});

test("a newer destructive migration refuses the rollback", () => {
  const input = {
    ...safe(),
    appliedMigrations: ["0001_a.sql", "0002_b.sql", "0003_c.sql"],
    migrationSql: { "0003_c.sql": "ALTER TABLE a DROP COLUMN x;" },
  };
  assert.deepEqual(codes(assessRollback(input)), ["newer_destructive_migration"]);
});

test("a newer migration that cannot be classified or read refuses the rollback", () => {
  const input = { ...safe(), appliedMigrations: ["0001_a.sql", "0002_b.sql", "0003_c.sql"] };
  assert.deepEqual(codes(assessRollback(input)), ["newer_unknown_migration"]);
  assert.deepEqual(
    codes(
      assessRollback({ ...input, migrationSql: { "0003_c.sql": "PRAGMA writable_schema = 1;" } }),
    ),
    ["newer_unknown_migration"],
  );
  assert.deepEqual(codes(assessRollback({ ...safe(), appliedMigrations: null })), [
    "migrations_unknown",
  ]);
  assert.deepEqual(codes(assessRollback({ ...safe(), targetMigrations: null })), [
    "migrations_unknown",
  ]);
});

test("a target that expects migrations the database lacks is refused", () => {
  assert.deepEqual(codes(assessRollback({ ...safe(), appliedMigrations: ["0001_a.sql"] })), [
    "target_migration_unapplied",
  ]);
});

test("Durable Object migration tags must match", () => {
  const input = safe();
  assert.deepEqual(codes(assessRollback({ ...input, target: { ...input.target, tags: ["v1"] } })), [
    "do_tags_differ",
  ]);
  assert.deepEqual(
    codes(assessRollback({ ...input, current: { ...input.current, tags: ["v1", "v2", "v3"] } })),
    ["do_tags_differ"],
  );
  assert.deepEqual(codes(assessRollback({ ...input, target: { ...input.target, tags: null } })), [
    "do_tags_unknown",
  ]);
});

test("the replica mode must be readable; a drift is reset, not refused", () => {
  assert.deepEqual(
    codes(assessRollback({ ...safe(), replica: { configured: "auto", actual: undefined } })),
    ["replica_mode_unknown"],
  );
  assert.deepEqual(
    codes(assessRollback({ ...safe(), replica: { configured: "maybe", actual: "auto" } })),
    ["replica_mode_unknown"],
  );
  const drift = assessRollback({ ...safe(), replica: { configured: "disabled", actual: "auto" } });
  assert.equal(drift.ok, true);
  assert.ok(drift.notes.some((note) => /sets disabled after verifying/.test(note)));
});

test("an unidentified, identical or in-flight target is refused", () => {
  const input = safe();
  assert.deepEqual(codes(assessRollback({ ...input, target: null })).slice(0, 1), [
    "no_previous_version",
  ]);
  assert.ok(
    codes(assessRollback({ ...input, target: { ...input.target, versionId: VERSION_B } })).includes(
      "same_version",
    ),
  );
  assert.ok(
    codes(assessRollback({ ...input, target: { ...input.target, commit: undefined } })).includes(
      "target_commit_unknown",
    ),
  );
  assert.ok(
    codes(assessRollback({ ...input, current: { ...input.current, commit: "main" } })).includes(
      "current_commit_unknown",
    ),
  );
  assert.ok(codes(assessRollback({ ...input, healthCommit: A })).includes("deploy_in_flight"));
});

test("Wrangler's list of restored secrets is read from its output", () => {
  const output = `? The following secrets have changed since version abc was deployed. Please confirm you wish to continue with the rollback
  * INGEST_TICKET_SECRET
  * STRIPE_WEBHOOK_SECRET
🤖 Using fallback value in non-interactive context: yes
Worker Version abc has been deployed to 100% of traffic.`;
  assert.deepEqual(restoredSecrets(output), ["INGEST_TICKET_SECRET", "STRIPE_WEBHOOK_SECRET"]);
  assert.deepEqual(restoredSecrets("Worker Version abc has been deployed to 100% of traffic."), []);
});

test("an unreadable list of restored secrets fails closed", () => {
  const header =
    "? The following secrets have changed since version abc was deployed. Please confirm\n";
  assert.deepEqual(restoredSecrets(`${header}  * STRIPE_SECRET_KEY\n  * INGEST_TICKET_SECRET.\n`), [
    "STRIPE_SECRET_KEY",
    "INGEST_TICKET_SECRET",
  ]);
  assert.deepEqual(restoredSecrets(`${header}  * not a name!\n`), ["UNPARSED"]);
  assert.deepEqual(restoredSecrets(`${header}  * A_SECRET\n  * odd line here\n`), [
    "A_SECRET",
    "UNPARSED",
  ]);
  assert.deepEqual(restoredSecrets(header), ["UNPARSED"]);
  assert.deepEqual(restoredSecrets("APIError: cannot roll back [code: 10220]"), ["UNPARSED"]);
});

test("a target on the live commit is refused", () => {
  const input = safe();
  assert.ok(
    codes(assessRollback({ ...input, target: { ...input.target, commit: B } })).includes(
      "same_commit",
    ),
  );
});

test("health gate needs the target commit, D1 and a verified webhook", () => {
  const health = {
    commit: A,
    d1Reachable: true,
    billing: { mode: "test", deploy: "1.1", webhook: "verified" },
  };
  assert.equal(healthGate(health, { commit: A, billingExpected: true }).ok, true);
  assert.equal(
    healthGate({ ...health, commit: B }, { commit: A, billingExpected: true }).ok,
    false,
  );
  assert.equal(
    healthGate(
      { ...health, billing: { ...health.billing, webhook: "unverified" } },
      { commit: A, billingExpected: true },
    ).ok,
    false,
  );
  assert.equal(
    healthGate({ ...health, d1Reachable: false }, { commit: A, billingExpected: true }).ok,
    false,
  );
  assert.equal(
    healthGate({ ...health, billing: { mode: "off" } }, { commit: A, billingExpected: false }).ok,
    true,
  );
  assert.equal(healthGate(health, { commit: A, billingExpected: false }).ok, false);
  assert.equal(healthGate(null, { commit: A, billingExpected: true }).ok, false);
});

function healthServer(commit) {
  const server = createServer((request, response) => {
    response.setHeader("cf-ray", "0123456789abcdef-AMS");
    response.setHeader("x-request-id", "0123456789abcdef-1");
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify(
        request.url === "/v1/health" ? { commit, version: "0.1.0", d1Reachable: true } : {},
      ),
    );
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

function run(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, options);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("ci-verify.sh health checks only the health route of an older commit", async () => {
  const server = await healthServer(A);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const env = { ...process.env, GITHUB_SHA: A, EXPECTED_VERSION: "0.1.0", RUNNER_TEMP: tmpdir() };
    const ok = await run("bash", [here("./ci-verify.sh"), "health", base], { env });
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /Health check passed/);
    assert.doesNotMatch(ok.stdout, /Gateway smoke/);
    const missing = await run("bash", [here("./ci-verify.sh"), "health", base], {
      env: { ...env, EXPECTED_VERSION: "" },
    });
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /EXPECTED_VERSION is required with health/);
  } finally {
    server.close();
  }
});

// Git hooks (the pre-push run of `npm test`) export GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE.
// Inherited, they would point the throwaway repository's git calls at the real checkout.
const withoutGitEnv = (env) =>
  Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_")));

function fixture(t, { newerMigration, tagsOnLive = ["v1", "v2"], extraEnv = {} }) {
  const root = mkdtempSync(join(tmpdir(), "rollback-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(join(repo, "migrations"), { recursive: true });
  const git = (...args) => {
    const result = spawnSync(
      "git",
      [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: repo, encoding: "utf8", env: withoutGitEnv(process.env) },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const config = (tags) =>
    `{ // fixture\n "env": { "staging": { "d1_databases": [{ "binding": "DB", "database_id": "5d1b4b6f-0000-4000-8000-000000000001" }],\n "migrations": [${tags.map((tag) => `{ "tag": "${tag}" }`).join(", ")}] } } }`;
  git("init", "-q", "-b", "main");
  assert.equal(
    realpathSync(git("rev-parse", "--show-toplevel")),
    realpathSync(repo),
    "the fixture must not touch another repository",
  );
  writeFileSync(join(repo, "wrangler.jsonc"), config(["v1", "v2"]));
  writeFileSync(join(repo, "package.json"), '{ "version": "0.1.0" }');
  writeFileSync(join(repo, "migrations", "0001_init.sql"), "CREATE TABLE a (id INTEGER);");
  git("add", "-A");
  git("commit", "-q", "-m", "A");
  const commitA = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "migrations", "0002_next.sql"), newerMigration);
  writeFileSync(join(repo, "wrangler.jsonc"), config(tagsOnLive));
  git("add", "-A");
  git("commit", "-q", "-m", "B");
  const commitB = git("rev-parse", "HEAD");

  const fixtures = join(root, "fixtures");
  mkdirSync(fixtures);
  const version = (id, commit, deployId) => ({
    id,
    resources: {
      bindings: [
        { type: "plain_text", name: "BUILD_COMMIT", text: commit },
        { type: "plain_text", name: "DEPLOY_ID", text: deployId },
        { type: "secret_text", name: "STRIPE_SECRET_KEY" },
      ],
    },
  });
  writeFileSync(
    join(fixtures, `version-${VERSION_A}.json`),
    JSON.stringify(version(VERSION_A, commitA, "100.1")),
  );
  writeFileSync(
    join(fixtures, `version-${VERSION_B}.json`),
    JSON.stringify(version(VERSION_B, commitB, "101.1")),
  );
  writeFileSync(
    join(fixtures, "deployments.json"),
    JSON.stringify([
      {
        id: "d1",
        created_on: "2026-12-05T10:00:00Z",
        versions: [{ version_id: VERSION_A, percentage: 100 }],
      },
      {
        id: "d2",
        created_on: "2026-12-05T11:00:00Z",
        versions: [{ version_id: VERSION_B, percentage: 100 }],
      },
    ]),
  );
  writeFileSync(
    join(fixtures, "applied.json"),
    JSON.stringify([
      { success: true, results: [{ name: "0001_init.sql" }, { name: "0002_next.sql" }] },
    ]),
  );
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "npx"),
    `#!/usr/bin/env bash
case "$*" in
  *"deployments list"*) cat "${fixtures}/deployments.json" ;;
  *"versions view"*) for arg in "$@"; do [[ "$arg" =~ ^[0-9a-f-]{36}$ ]] && cat "${fixtures}/version-$arg.json"; done; exit 0 ;;
  *"d1 execute"*) cat "${fixtures}/applied.json" ;;
  *) echo "unexpected wrangler call: $*" >&2; exit 2 ;;
esac
`,
  );
  chmodSync(join(bin, "npx"), 0o755);
  const mock = `globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith("/v1/health")) return Response.json({ commit: process.env.MOCK_LIVE_COMMIT, d1Reachable: true }, { status: Number(process.env.MOCK_HEALTH_STATUS || 200) });
    if (target.includes("/d1/database/")) return Response.json({ success: true, result: { uuid: "5d1b4b6f-0000-4000-8000-000000000001", read_replication: { mode: "auto" } } });
    throw new Error("unexpected fetch " + target);
  };`;
  const preload = "data:text/javascript;base64," + Buffer.from(mock).toString("base64");
  const outputs = join(root, "outputs");
  const summary = join(root, "summary");
  writeFileSync(outputs, "");
  writeFileSync(summary, "");
  const cli = (...args) =>
    spawnSync(process.execPath, ["--import", preload, here("./ci-rollback.mjs"), ...args], {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...withoutGitEnv(process.env),
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_OUTPUT: outputs,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_SHA: commitB,
        CLOUDFLARE_ACCOUNT_ID: "c".repeat(32),
        CLOUDFLARE_API_TOKEN: "fixture-token",
        MOCK_LIVE_COMMIT: commitB,
        ...extraEnv,
      },
    });
  return {
    cli,
    commitA,
    commitB,
    fixtures,
    root,
    outputs: () => readFileSync(outputs, "utf8"),
    summary: () => readFileSync(summary, "utf8"),
  };
}

test("plan picks the previous version and writes its outputs", (t) => {
  const f = fixture(t, {
    newerMigration: "CREATE TABLE b (id INTEGER); ALTER TABLE a ADD COLUMN note TEXT;",
  });
  const result = f.cli("plan", "staging", "https://staging.example/");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const outputs = Object.fromEntries(
    f
      .outputs()
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );
  assert.match(outputs.applied_digest, /^[0-9a-f]{64}$/);
  delete outputs.applied_digest;
  assert.deepEqual(outputs, {
    target_version: VERSION_A,
    target_commit: f.commitA,
    target_deploy_id: "100.1",
    target_package_version: "0.1.0",
    live_version: VERSION_B,
    live_commit: f.commitB,
  });
  assert.match(f.summary(), /Rollback plan for staging: allowed/);
});

test("plan refuses a database moved past the target by a destructive migration", (t) => {
  const f = fixture(t, { newerMigration: "ALTER TABLE a DROP COLUMN id;" });
  const result = f.cli("plan", "staging", "https://staging.example");
  assert.equal(result.status, 1);
  assert.match(f.summary(), /Rollback plan for staging: refused/);
  assert.match(f.summary(), /Refused \(newer_destructive_migration\)/);
  assert.equal(f.outputs(), "");
});

test("plan refuses across a Durable Object migration", (t) => {
  const f = fixture(t, {
    newerMigration: "CREATE TABLE b (id INTEGER);",
    tagsOnLive: ["v1", "v2", "v3"],
  });
  const result = f.cli("plan", "staging", "https://staging.example");
  assert.equal(result.status, 1);
  assert.match(f.summary(), /Refused \(do_tags_differ\)/);
});

test("plan still works when the live health route answers 5xx", (t) => {
  const f = fixture(t, {
    newerMigration: "CREATE TABLE b (id INTEGER);",
    extraEnv: { MOCK_HEALTH_STATUS: "503" },
  });
  const result = f.cli("plan", "staging", "https://staging.example");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(f.outputs(), /target_version=/);
});

test("plan refuses when health reports a different commit than the live version", (t) => {
  const f = fixture(t, {
    newerMigration: "CREATE TABLE b (id INTEGER);",
    extraEnv: { MOCK_LIVE_COMMIT: "c".repeat(40) },
  });
  assert.equal(f.cli("plan", "staging", "https://staging.example").status, 1);
  assert.match(f.summary(), /Refused \(deploy_in_flight\)/);
});

test("plan skips an earlier version that runs the live commit", (t) => {
  const f = fixture(t, { newerMigration: "CREATE TABLE b (id INTEGER);" });
  const VERSION_C = "33333333-3333-4333-8333-333333333333";
  writeFileSync(
    join(f.fixtures, `version-${VERSION_C}.json`),
    JSON.stringify({
      id: VERSION_C,
      resources: { bindings: [{ type: "plain_text", name: "BUILD_COMMIT", text: f.commitB }] },
    }),
  );
  writeFileSync(
    join(f.fixtures, "deployments.json"),
    JSON.stringify([
      {
        id: "d1",
        created_on: "2026-12-05T10:00:00Z",
        versions: [{ version_id: VERSION_A, percentage: 100 }],
      },
      {
        id: "d2",
        created_on: "2026-12-05T11:00:00Z",
        versions: [{ version_id: VERSION_C, percentage: 100 }],
      },
      {
        id: "d3",
        created_on: "2026-12-05T12:00:00Z",
        versions: [{ version_id: VERSION_B, percentage: 100 }],
      },
    ]),
  );
  const result = f.cli("plan", "staging", "https://staging.example");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(f.outputs(), new RegExp(`target_version=${VERSION_A}`));
});

test("recheck fails when a deploy changed the live version or the migrations", (t) => {
  const f = fixture(t, { newerMigration: "CREATE TABLE b (id INTEGER);" });
  assert.equal(f.cli("plan", "staging", "https://staging.example").status, 0);
  const planned = Object.fromEntries(
    f
      .outputs()
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );
  const run = (env) =>
    spawnSync(process.execPath, [here("./ci-rollback.mjs"), "recheck", "staging"], {
      cwd: f.root,
      encoding: "utf8",
      env: {
        ...withoutGitEnv(process.env),
        PATH: `${join(f.root, "bin")}:${process.env.PATH}`,
        ...env,
      },
    });
  assert.equal(
    run({ LIVE_VERSION: planned.live_version, APPLIED_DIGEST: planned.applied_digest }).status,
    0,
  );
  const moved = run({ LIVE_VERSION: VERSION_A, APPLIED_DIGEST: planned.applied_digest });
  assert.equal(moved.status, 1);
  assert.match(moved.stdout, /a deploy ran since/);
  assert.equal(
    run({ LIVE_VERSION: planned.live_version, APPLIED_DIGEST: "0".repeat(64) }).status,
    1,
  );
});

test("secrets reports every restored name, Stripe included, and flags the job", (t) => {
  const f = fixture(t, { newerMigration: "CREATE TABLE b (id INTEGER);" });
  const log = join(f.root, "rollback.log");
  const githubEnv = join(f.root, "github-env");
  writeFileSync(githubEnv, "");
  writeFileSync(
    log,
    "? The following secrets have changed since version x was deployed. Please confirm\n  * STRIPE_WEBHOOK_SECRET\n  * IGDB_IMAGE_SIGNING_KEY\n",
  );
  const result = spawnSync(process.execPath, [here("./ci-rollback.mjs"), "secrets", log], {
    encoding: "utf8",
    env: {
      ...withoutGitEnv(process.env),
      GITHUB_ENV: githubEnv,
      GITHUB_STEP_SUMMARY: join(f.root, "summary"),
    },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(
    readFileSync(githubEnv, "utf8"),
    "ROLLBACK_RESTORED_SECRETS=STRIPE_WEBHOOK_SECRET,IGDB_IMAGE_SIGNING_KEY\n",
  );
  assert.match(result.stdout, /`STRIPE_WEBHOOK_SECRET`/);
  assert.match(result.stdout, /nothing re-checks them/);
  writeFileSync(githubEnv, "");
  writeFileSync(log, "Worker Version x has been deployed to 100% of traffic.\n");
  assert.equal(
    spawnSync(process.execPath, [here("./ci-rollback.mjs"), "secrets", log], {
      encoding: "utf8",
      env: { ...withoutGitEnv(process.env), GITHUB_ENV: githubEnv },
    }).status,
    0,
  );
  assert.equal(readFileSync(githubEnv, "utf8"), "");
});

test("record writes both versions and BUILD_COMMITs to the job summary", (t) => {
  const f = fixture(t, { newerMigration: "CREATE TABLE b (id INTEGER);" });
  const result = f.cli("record", "staging");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const text = f.summary();
  assert.ok(text.includes(`| This deploy | \`${VERSION_B}\` | \`${f.commitB}\` |`), text);
  assert.ok(
    text.includes(`| Previous (rollback target) | \`${VERSION_A}\` | \`${f.commitA}\` |`),
    text,
  );
});

test("record names the same target as plan when an earlier version runs the live commit", (t) => {
  const f = fixture(t, { newerMigration: "CREATE TABLE b (id INTEGER);" });
  const VERSION_C = "33333333-3333-4333-8333-333333333333";
  writeFileSync(
    join(f.fixtures, `version-${VERSION_C}.json`),
    JSON.stringify({
      id: VERSION_C,
      resources: { bindings: [{ type: "plain_text", name: "BUILD_COMMIT", text: f.commitB }] },
    }),
  );
  writeFileSync(
    join(f.fixtures, "deployments.json"),
    JSON.stringify([
      {
        id: "d1",
        created_on: "2026-12-05T10:00:00Z",
        versions: [{ version_id: VERSION_A, percentage: 100 }],
      },
      {
        id: "d2",
        created_on: "2026-12-05T11:00:00Z",
        versions: [{ version_id: VERSION_C, percentage: 100 }],
      },
      {
        id: "d3",
        created_on: "2026-12-05T12:00:00Z",
        versions: [{ version_id: VERSION_B, percentage: 100 }],
      },
    ]),
  );
  assert.equal(f.cli("record", "staging").status, 0);
  assert.ok(f.summary().includes(`| Previous (rollback target) | \`${VERSION_A}\` |`), f.summary());
});

test("record never fails a deploy when Cloudflare cannot be read", () => {
  const result = spawnSync(process.execPath, [here("./ci-rollback.mjs"), "record", "staging"], {
    encoding: "utf8",
    env: { ...withoutGitEnv(process.env), PATH: "/nonexistent", GITHUB_STEP_SUMMARY: "" },
    cwd: tmpdir(),
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /::warning::ci-rollback record/);
});
