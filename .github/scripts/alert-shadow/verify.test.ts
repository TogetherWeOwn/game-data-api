// Price-alert shadow proof: one shadow verification pass as its own process. run.mjs exports the site's captured
// readings and alert rules (read only), and the previous pass's isolated databases if any. This process restores them,
// runs one pass of the ledger (ledger.ts) and asks it whether to activate, then dumps the isolated databases.
// run.mjs writes it into test/ of the candidate tree with its input; it is not one of the repo's tests.
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { migrate } from "./helpers";
import { activation, type Fault, shadowPass, target } from "./zz-ledger";

type Row = Record<string, unknown>;
interface DbDump {
  tables: Record<string, { sql: string; rows: Row[] }>;
  triggers: { name: string; sql: string }[];
}
interface Input {
  at: number;
  rules: Row[];
  captures: Row[];
  catalog: Record<string, Row[]>;
  previous: Record<"reference" | "candidate", DbDump> | null;
  fault: string | null;
}
const INPUT = __INPUT__ as Input;
const iso = env as unknown as {
  UNMIGRATED_DB: D1Database;
  CANDIDATE_DB: D1Database;
  TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
};
const DBS = { reference: iso.UNMIGRATED_DB, candidate: iso.CANDIDATE_DB };

beforeAll(async () => {
  await migrate();
  await applyD1Migrations(iso.UNMIGRATED_DB, iso.TEST_MIGRATIONS);
  await applyD1Migrations(iso.CANDIDATE_DB, iso.TEST_MIGRATIONS);
});

const SKIP = "name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'";
async function dumpDb(db: D1Database): Promise<DbDump> {
  const { results } = await db
    .prepare(
      `SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'trigger') AND ${SKIP}`,
    )
    .all<{ type: string; name: string; sql: string }>();
  const tables: DbDump["tables"] = {};
  for (const t of results.filter((r) => r.type === "table"))
    tables[t.name] = {
      sql: t.sql,
      rows: (await db.prepare(`SELECT * FROM "${t.name}"`).all<Row>()).results,
    };
  return {
    tables,
    triggers: results.filter((r) => r.type === "trigger").map(({ name, sql }) => ({ name, sql })),
  };
}
async function restoreDb(db: D1Database, dump: DbDump) {
  const { results } = await db
    .prepare(`SELECT type, name FROM sqlite_master WHERE type IN ('table', 'trigger') AND ${SKIP}`)
    .all<{ type: string; name: string }>();
  for (const t of results.filter((r) => r.type === "trigger"))
    await db.prepare(`DROP TRIGGER "${t.name}"`).run();
  for (const [name, t] of Object.entries(dump.tables))
    if (!results.some((r) => r.name === name)) await db.prepare(t.sql).run();
  const names = [
    ...new Set([
      ...results.filter((r) => r.type === "table").map((r) => r.name),
      ...Object.keys(dump.tables),
    ]),
  ];
  await db.batch([
    db.prepare("PRAGMA defer_foreign_keys = on"),
    ...names.map((n) => db.prepare(`DELETE FROM "${n}"`)),
    ...Object.entries(dump.tables).flatMap(([name, t]) =>
      t.rows.map((r) => {
        const cols = Object.keys(r);
        return db
          .prepare(
            `INSERT INTO "${name}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
          )
          .bind(...cols.map((c) => r[c]));
      }),
    ),
  ]);
  for (const t of dump.triggers) await db.prepare(t.sql).run();
}

it("one verification pass in a new process", async () => {
  // The site's rules and captures become this process's view of the live database, under one synthetic key.
  const db = env.DB;
  await db.batch([
    db.prepare(
      "INSERT INTO accounts (id, name, plan, created_at, updated_at) VALUES ('acct_mirror', 'mirror', 'starter', '', '')",
    ),
    db
      .prepare(
        "INSERT INTO api_keys (id, account_id, key_hash, last4, status, created_at) VALUES ('mirrorkey0000000', 'acct_mirror', ?, '0000', 'active', '')",
      )
      .bind("1".repeat(64)),
    ...INPUT.rules.map((r, i) =>
      db
        .prepare(`INSERT INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id, store, region, currency,
      drop_percent, target_minor, created_at, verified_at) VALUES (?, 'mirrorkey0000000', '', '', '', ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(
          `mirror-${i}`,
          r.game_id,
          r.store,
          r.region,
          r.currency,
          r.drop_percent,
          r.target_minor,
          r.created_at,
          r.verified_at,
        ),
    ),
    db.prepare("PRAGMA defer_foreign_keys = on"),
    ...Object.entries(INPUT.catalog).flatMap(([table, rows]) =>
      rows.map((r) => {
        const cols = Object.keys(r);
        return db
          .prepare(
            `INSERT OR IGNORE INTO ${table} (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
          )
          .bind(...cols.map((c) => r[c]));
      }),
    ),
    ...INPUT.captures.map((r) => {
      const cols = Object.keys(r);
      return db
        .prepare(
          `INSERT INTO price_input_capture (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
        )
        .bind(...cols.map((c) => r[c]));
    }),
  ]);
  if (INPUT.previous)
    for (const name of ["reference", "candidate"] as const)
      await restoreDb(DBS[name], INPUT.previous[name]);
  const fault: Fault | undefined =
    INPUT.fault === null
      ? undefined
      : () => {
          throw new Error(INPUT.fault!);
        };
  const pass = await shadowPass(INPUT.at, target(DBS.reference), target(DBS.candidate), { fault });
  const gate = await activation(env.DB, DBS.reference);
  const ledger = (
    await DBS.reference
      .prepare("SELECT state, seq, detail FROM shadow_verdict ORDER BY n")
      .all<Row>()
  ).results;
  const drops = (
    await DBS.reference
      .prepare(
        "SELECT product_id, previous_minor, final_minor, observed_at FROM price_alert_drops ORDER BY observed_at",
      )
      .all<Row>()
  ).results;
  console.log(
    "VERIFY " +
      JSON.stringify({
        pass: pass.state,
        detail: pass.detail,
        gate,
        ledger,
        referenceDrops: drops,
        captures: INPUT.captures.length,
      }),
  );
  console.log(
    "DUMP " +
      JSON.stringify({
        reference: await dumpDb(DBS.reference),
        candidate: await dumpDb(DBS.candidate),
      }),
  );
  expect(pass.state).not.toBe("busy");
});
