// The operator steps of a price alert hold (docs/operations/10_deployments.md, "Holding price alerts").
//   node scripts/alert-recovery.mjs hold <reason> <starting export>
//       SQL that starts a hold naming that export, failing once capture is at its cap, while a hold is on, or when the
//       export holds capture rows production does not
//   node scripts/alert-recovery.mjs marks                        SQL listing every success a non-capturing build wrote
//   node scripts/alert-recovery.mjs drained <earlier> <later>    exit 1 if <later> holds a success <earlier> does not
//   node scripts/alert-recovery.mjs snapshot                     SQL listing the hold and the capture after its start
//   node scripts/alert-recovery.mjs end                          SQL that lifts the hold and takes the last snapshot at once
//   node scripts/alert-recovery.mjs release <starting export> <ending export> <snapshot>
//       replays the captured readings on this checkout and prints SQL that releases drops for the price falls it saw, or
//       exits 1, printing no SQL, when the exports and the snapshot disagree
// The exports are `wrangler d1 export` files and the snapshot a `wrangler d1 execute --json` output. The release SQL is
// for `wrangler d1 execute --file` and may be rerun, run beside another pass, or rerun after it stopped partway.
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DAY_MS = 86_400_000;
// CAPTURE_ROWS in src/prices/capture.ts: once MAX(seq) reaches it the capture stops for good, so readings after it
// cannot be replayed and a hold could only strand its drops.
export const CAPTURE_ROWS = 20_000;
const CHUNK = 200;
const RELEASED = "release:";

// A capturing build writes source_read_at = last_success_at with each success, and records whether the success it
// replaced was its own. These are the successes no capture holds: the latest one if a non-capturing build wrote it,
// and the one before if the capturing build replaced it. A pair absent from an earlier listing was committed since,
// up to one later success per check.
export const MARKS_SQL = `SELECT store, region, check_key, last_success_at AS at FROM price_check
WHERE last_success_at IS NOT NULL AND source_read_at IS NOT last_success_at
UNION SELECT store, region, check_key, previous_success_at FROM price_check
WHERE source_read_at = last_success_at AND previous_success_at > 0
  AND json_extract(previous_read, '$.previousSuccessAt') IS NULL`;

const rowsOf = (output) =>
  (Array.isArray(output) ? output : [output]).flatMap((part) => part.results ?? part);
const markKey = ({ store, region, check_key, at }) =>
  JSON.stringify([store, region, check_key, at]);

export function uncaptured(earlier, later) {
  const seen = new Set(rowsOf(earlier).map(markKey));
  return rowsOf(later).filter((mark) => !seen.has(markKey(mark)));
}

// The hold and, in one statement, every capture row after its starting export, readings included. The snapshot is
// this listing taken from production; release takes it again from the ending export, so both name the same hold and
// hold the same readings, byte for byte.
export const SNAPSHOT_SQL = `SELECT h.token, h.start_sha, h.start_after, h.held_after, h.lifted_through,
  c.seq, c.store, c.region, c.check_key, c.fetched_at, c.body_hash, c.part, c.reading
FROM price_alert_hold h LEFT JOIN price_input_capture c ON c.seq > h.start_after ORDER BY c.seq`;

const CAPTURE_SQL = "SELECT COALESCE(MAX(seq), 0) AS seq FROM price_input_capture";

// The starting export's digest and last capture seq, as `hold` records them.
export function startOf(exportText) {
  const sha = createHash("sha256").update(exportText).digest("hex");
  const seqs = [
    ...exportText.matchAll(/^INSERT INTO "price_input_capture" \([^)]*\) VALUES\((\d+),/gm),
  ];
  return { sha, after: Math.max(0, ...seqs.map(([, seq]) => Number(seq))) };
}

// The id is 0, which price_alert_hold's CHECK (id = 1) refuses, past the cap, while a hold is on, or when the starting
// export reaches past production's capture, so the statement fails rather than hold. A lifted hold is replaced.
export const holdStatement = (reason, { sha, after }) => `INSERT INTO price_alert_hold
  (id, token, since, reason, start_sha, start_after, held_after)
SELECT CASE WHEN m < ${CAPTURE_ROWS} AND m >= ${after}
    AND NOT EXISTS (SELECT 1 FROM price_alert_hold WHERE lifted_through IS NULL) THEN 1 ELSE 0 END,
  lower(hex(randomblob(16))), unixepoch() * 1000, ${text(reason)}, '${sha}', ${after}, m
FROM (SELECT COALESCE(MAX(seq), 0) AS m FROM price_input_capture) WHERE true
ON CONFLICT (id) DO UPDATE SET token = excluded.token, since = excluded.since, reason = excluded.reason,
  start_sha = excluded.start_sha, start_after = excluded.start_after, held_after = excluded.held_after,
  lifted_through = NULL
WHERE price_alert_hold.lifted_through IS NOT NULL`;

// Lifting records the capture's last seq in the same statement, so the hold row says which readings it held.
export const LIFT_SQL = `UPDATE price_alert_hold SET lifted_through = (SELECT COALESCE(MAX(seq), 0) FROM price_input_capture)
WHERE lifted_through IS NULL`;

const HOLD = ["token", "start_sha", "start_after", "held_after", "lifted_through"];
const READING = [
  "seq",
  "store",
  "region",
  "check_key",
  "fetched_at",
  "body_hash",
  "part",
  "reading",
];
const listed = (row, columns) => JSON.stringify(columns.map((column) => row[column] ?? null));
const partsOf = (reading) => {
  try {
    return JSON.parse(reading).parts ?? 1;
  } catch {
    return undefined;
  }
};

// Why the evidence cannot stand for the capture the hold covered: [] when the snapshot and the ending export name the
// same hold, the starting export is the one that hold recorded, the ending export holds exactly the snapshot's rows up
// to the replay's end, every reading there is whole, and capture is under its cap. Rows are compared by seq, identity
// and reading text, so seq may have gaps. snapshot and ending are SNAPSHOT_SQL listings; start is the starting
// export's digest and last seq. Returns the replay range, after = the starting export's last seq and through = the
// capture's last seq when the hold was lifted, else the snapshot's, and held = its last seq when the hold began.
export function mismatched(snapshot, ending, start) {
  const taken = rowsOf(snapshot);
  const ended = rowsOf(ending);
  const hold = taken[0];
  if (!hold || !isCount(hold.held_after)) return { problems: ["the snapshot lists no hold"] };
  const problems = [];
  if (!ended[0]) problems.push("the ending export holds no hold");
  else if (listed(ended[0], HOLD) !== listed(hold, HOLD))
    problems.push(
      `the ending export was taken under hold ${listed(ended[0], HOLD)}, the snapshot under ${listed(hold, HOLD)}`,
    );
  if (start.sha !== hold.start_sha || start.after !== hold.start_after)
    problems.push(
      `the starting export (sha256 ${start.sha}, seq ${start.after}) is not the one hold ${hold.token} records (sha256 ${hold.start_sha}, seq ${hold.start_after})`,
    );
  const { start_after: after, held_after: held, lifted_through: lifted } = hold;
  const bySeq = (rows, name) => {
    const map = new Map();
    for (const row of rows) {
      if (row.seq === null || row.seq === undefined) continue;
      if (!isCount(row.seq) || row.seq <= after)
        problems.push(`${name} has a row outside the hold's capture`);
      else if (map.has(row.seq)) problems.push(`${name} repeats seq ${row.seq}`);
      else map.set(row.seq, row);
    }
    return map;
  };
  const seen = bySeq(taken, "the snapshot");
  const found = bySeq(ended, "the ending export");
  const through = lifted ?? Math.max(held, ...seen.keys());
  if (through >= CAPTURE_ROWS) {
    problems.push(
      `capture is at its cap: seq ${through} >= ${CAPTURE_ROWS}, so later readings were not captured`,
    );
  }
  for (const [seq, row] of seen) {
    if (seq > through) continue;
    if (!found.has(seq))
      problems.push(`the ending export lacks seq ${seq}, which the snapshot holds`);
    else if (listed(found.get(seq), READING) !== listed(row, READING))
      problems.push(`seq ${seq} differs between the snapshot and the ending export`);
  }
  for (const seq of found.keys())
    if (seq <= through && !seen.has(seq))
      problems.push(`the ending export holds seq ${seq}, which the snapshot does not`);
  const readings = new Map();
  for (const row of seen.values()) {
    if (row.seq > through) continue;
    const key = JSON.stringify([
      row.store,
      row.region,
      row.check_key,
      row.fetched_at,
      row.body_hash,
    ]);
    readings.set(key, [...(readings.get(key) ?? []), row]);
  }
  for (const [key, rowsOfReading] of readings) {
    const head = rowsOfReading.find(({ part }) => part === 0);
    const total = head && partsOf(head.reading);
    const parts = rowsOfReading.map(({ part }) => part).sort((a, b) => a - b);
    const whole =
      isCount(total) && parts.length === total && parts.every((part, index) => part === index);
    if (!whole)
      problems.push(`reading ${key} has parts [${parts}] of ${total ?? "an unknown count"}`);
  }
  return { problems, after, through, held };
}

const TEXT = ["store", "region", "product_id", "currency"];
const NUMBERS = ["previous_minor", "final_minor", "observed_at"];
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;

// A price movement the replay saw: a product's priced final price falling at an observation, as price_current's
// update records it. It carries no rule, game or slug: the release resolves those in production when it is applied.
function parseMovement(move) {
  for (const field of TEXT) {
    if (typeof move?.[field] !== "string" || move[field] === "")
      throw new Error(`a movement needs text ${field}: ${JSON.stringify(move)}`);
  }
  for (const field of NUMBERS) {
    if (!isCount(move[field]))
      throw new Error(`a movement needs a whole ${field}: ${JSON.stringify(move)}`);
  }
  const { store, region, product_id, currency, previous_minor, final_minor, observed_at } = move;
  // One drop per product in a reading, so a pass with a different answer for the reading cannot queue a second.
  const id = `${RELEASED}${JSON.stringify([store, region, currency, product_id, observed_at])}`;
  return { id, store, region, product_id, currency, previous_minor, final_minor, observed_at };
}

const text = (value) => `'${value.replaceAll("'", "''")}'`;

// What price_alert_capture_drop (migration 0029) decides for a movement m, read from production when the release is
// applied: the product's canonical game through at most 32 merges, its slug, and whether a verified alert of an active
// key and account covers it. So the ending export's rules and catalog never decide a release, an alert deleted or a
// key revoked since gets nothing, and the drain checks each delivery against production again.
const GAME = (store, product) => `COALESCE((WITH RECURSIVE chain(id, hops) AS (
    SELECT game_id, 0 FROM game_external_ids WHERE provider = ${store} AND external_id = ${product}
    UNION ALL
    SELECT g.merged_into, chain.hops + 1 FROM chain JOIN games g ON g.id = chain.id
    WHERE g.merged_into IS NOT NULL AND chain.hops < 32
  ) SELECT chain.id FROM chain JOIN games g ON g.id = chain.id WHERE g.merged_into IS NULL), '')`;
const COVERED = `EXISTS (WITH RECURSIVE members(id, hops) AS (
    SELECT m.game_id, 0 WHERE m.game_id <> ''
    UNION ALL
    SELECT g.id, members.hops + 1 FROM members JOIN games g ON g.merged_into = members.id WHERE members.hops < 32
  ) SELECT 1 FROM price_alerts a
  JOIN api_keys k ON k.id = a.key_id JOIN accounts account ON account.id = k.account_id
  WHERE a.verified_at IS NOT NULL AND a.verified_at <= m.observed_at
    AND a.region = m.region AND a.currency = m.currency
    AND a.store IN ('', m.store) AND a.game_id IN (SELECT '' UNION ALL SELECT id FROM members)
    AND k.status = 'active' AND (k.expires_at IS NULL OR k.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    AND account.status = 'active' AND account.plan IN ('starter', 'pro', 'business')
    AND ((a.drop_percent IS NOT NULL AND m.final_minor * 100 <= m.previous_minor * (100 - a.drop_percent))
      OR (a.target_minor IS NOT NULL AND m.previous_minor > a.target_minor AND m.final_minor <= a.target_minor)))`;

// replayed: the [store, region, fetched_at] of each reading the replay covered. movements: the price falls it saw. The
// live build's own held drops for those readings are replaced by drops for the movements production's alerts cover;
// drops of readings the replay did not cover stay held until a pass covers them or they expire.
export function releaseStatements({ replayed, movements }) {
  const readings = new Set(replayed.map((reading) => JSON.stringify(reading)));
  const rows = movements
    .map(parseMovement)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const { store, region, observed_at } of rows) {
    if (!readings.has(JSON.stringify([store, region, observed_at])))
      throw new Error(
        `a movement at ${store} ${region} ${observed_at} is not from a replayed reading`,
      );
  }
  if (new Set(rows.map(({ id }) => id)).size !== rows.length) {
    throw new Error("a replay moves each product at most once in a reading");
  }
  const now = "unixepoch() * 1000";
  const statements = [];
  const covered = [...readings].map((reading) => JSON.parse(reading));
  for (let start = 0; start < covered.length; start += CHUNK) {
    statements.push(`DELETE FROM price_alert_drops WHERE held = 1 AND substr(id, 1, ${RELEASED.length}) <> '${RELEASED}'
  AND EXISTS (SELECT 1 FROM json_each(${text(JSON.stringify(covered.slice(start, start + CHUNK)))}) r
    WHERE json_extract(r.value, '$[0]') = price_alert_drops.store AND json_extract(r.value, '$[1]') = price_alert_drops.region
      AND json_extract(r.value, '$[2]') = price_alert_drops.observed_at)`);
  }
  const field = (column) => `json_extract(value, '$.${column}')`;
  for (let start = 0; start < rows.length; start += CHUNK) {
    const list = `json_each(${text(JSON.stringify(rows.slice(start, start + CHUNK)))})`;
    const ids = `SELECT json_extract(value, '$.id') FROM ${list}`;
    // Inserted held, recorded, then released: the drain sees a drop only once its release is recorded, and a
    // recorded release is never inserted again, so a rerun cannot queue a drop the drain already sent.
    statements.push(
      `INSERT INTO price_alert_drops (id, store, product_id, region, currency, game_id, product_slug, previous_minor,
  final_minor, observed_at, held)
SELECT m.id, m.store, m.product_id, m.region, m.currency, m.game_id,
  (SELECT slug FROM store_product_slug WHERE store = m.store AND product_id = m.product_id),
  m.previous_minor, m.final_minor, m.observed_at, 1
FROM (SELECT ${["id", "store", "product_id", "region", "currency", "previous_minor", "final_minor", "observed_at"].map((column) => `${field(column)} AS ${column}`).join(", ")},
  ${GAME(field("store"), field("product_id"))} AS game_id FROM ${list}) m
WHERE m.observed_at >= ${now} - ${DAY_MS} AND m.id NOT IN (SELECT id FROM price_alert_release) AND ${COVERED}
ON CONFLICT (id) DO NOTHING`,
      `INSERT INTO price_alert_release (id, released_at)
SELECT id, ${now} FROM price_alert_drops WHERE id IN (${ids}) ON CONFLICT (id) DO NOTHING`,
      `UPDATE price_alert_drops SET held = 0
WHERE held = 1 AND id IN (${ids}) AND id IN (SELECT id FROM price_alert_release)`,
    );
  }
  return statements;
}

// A capturing build records a success (source_read_at = last_success_at) in the batch that captures its reading, so
// an export holding such a success without its capture row lacks a reading, even one at the end of its capture.
const UNCAPTURED_SQL = `SELECT p.store, p.region, p.check_key, p.last_success_at AS at FROM price_check p
WHERE p.source_read_at = p.last_success_at AND NOT EXISTS (SELECT 1 FROM price_input_capture c
  WHERE c.store = p.store AND c.region = p.region AND c.check_key = p.check_key AND c.fetched_at = p.last_success_at
    AND c.part = 0)
ORDER BY p.store, p.region, p.check_key`;

const SCHEMA_SQL = `SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index', 'trigger', 'view')
  AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name <> 'd1_migrations'
ORDER BY type, name`;

// Loads both exports into local D1 as wrangler does, checks them against the snapshot and this checkout's schema, and
// replays the captured readings after the starting export, up to the hold's lift or else the snapshot, on this
// checkout's price writes. An export cut short loses its indexes and triggers, which come last, so the schema check
// also refuses a cut file.
async function replayExports(startFile, endFile, snapshotFile) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  const changed = git(
    "status",
    "--porcelain",
    "--",
    "src",
    "migrations",
    "scripts/alert-replay-worker.ts",
    "scripts/alert-recovery.mjs",
  );
  if (changed !== "") {
    return {
      problems: [
        `the replay runs this checkout's build, which has uncommitted changes:\n${changed}`,
      ],
    };
  }
  const snapshot = JSON.parse(readFileSync(snapshotFile, "utf8"));
  const start = startOf(readFileSync(startFile, "utf8"));
  const { build } = await import("esbuild");
  const { convertV4MiniflareOptions, Miniflare } = await import("miniflare");
  const { readD1Migrations } = await import("@cloudflare/vitest-plugin");
  const { unstable_getMiniflareWorkerOptions } = await import("wrangler");
  const temp = mkdtempSync(join(tmpdir(), "alert-replay-"));
  let mf;
  try {
    const state = join(temp, "state");
    const config = join(temp, "wrangler.json");
    const { workerOptions } = unstable_getMiniflareWorkerOptions(join(root, "wrangler.jsonc"));
    const databases = { DB: "start", END: "end", REF: "ref" };
    writeFileSync(
      config,
      JSON.stringify({
        name: "alert-replay",
        compatibility_date: workerOptions.compatibilityDate,
        d1_databases: Object.entries(databases).map(([binding, id]) => ({
          binding,
          database_name: id,
          database_id: id,
        })),
      }),
    );
    const wrangler = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
    for (const [name, file] of [
      ["start", startFile],
      ["end", endFile],
    ]) {
      const run = spawnSync(
        process.execPath,
        [
          wrangler,
          "d1",
          "execute",
          name,
          "--local",
          "--persist-to",
          state,
          "-c",
          config,
          "--file",
          resolve(file),
        ],
        {
          encoding: "utf8",
          env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "true" },
          maxBuffer: 1 << 28,
        },
      );
      if (run.status !== 0) {
        return {
          problems: [
            `the ${name}ing export does not load: ${`${run.stdout}${run.stderr}`.trim().slice(-400)}`,
          ],
        };
      }
    }
    await build({
      entryPoints: [join(root, "scripts", "alert-replay-worker.ts")],
      bundle: true,
      format: "esm",
      platform: "neutral",
      conditions: ["workerd", "worker", "browser"],
      mainFields: ["browser", "module", "main"],
      external: ["cloudflare:*", "node:*"],
      outfile: join(temp, "worker.mjs"),
      logLevel: "error",
    });
    mf = new Miniflare(
      convertV4MiniflareOptions({
        workers: [
          {
            name: "alert-replay",
            modules: true,
            scriptPath: join(temp, "worker.mjs"),
            modulesRoot: temp,
            compatibilityDate: workerOptions.compatibilityDate,
            compatibilityFlags: workerOptions.compatibilityFlags,
            d1Databases: databases,
            r2Buckets: { DATA: "data" },
          },
        ],
        resourcePersistencePath: join(state, "v3"),
      }),
    );
    const ref = await mf.getD1Database("REF");
    for (const migration of await readD1Migrations(join(root, "migrations"))) {
      await ref.batch(migration.queries.map((query) => ref.prepare(query)));
    }
    const all = async (binding, query) =>
      (await (await mf.getD1Database(binding)).prepare(query).all()).results;
    const problems = [];
    const schema = (await all("REF", SCHEMA_SQL)).map(({ type, name }) => `${type} ${name}`);
    for (const [binding, name] of [
      ["DB", "starting"],
      ["END", "ending"],
    ]) {
      const held = (await all(binding, SCHEMA_SQL)).map(
        ({ type, name: object }) => `${type} ${object}`,
      );
      for (const object of schema)
        if (!held.includes(object)) problems.push(`the ${name} export lacks ${object}`);
      for (const object of held)
        if (!schema.includes(object))
          problems.push(
            `the ${name} export holds ${object}, which this checkout's migrations do not create`,
          );
    }
    for (const [binding, name] of [
      ["DB", "starting"],
      ["END", "ending"],
    ]) {
      if (problems.length > 0) break;
      for (const success of await all(binding, UNCAPTURED_SQL))
        problems.push(`the ${name} export lacks the capture of its success ${markKey(success)}`);
    }
    const [{ seq: last }] = await all("DB", CAPTURE_SQL);
    if (last !== start.after)
      problems.push(`the starting export's capture ends at seq ${last}, not ${start.after}`);
    const {
      problems: differ,
      after,
      through,
      held,
    } = mismatched(snapshot, await all("END", SNAPSHOT_SQL), start);
    problems.push(...differ);
    if (problems.length > 0) return { problems };
    const response = await mf.dispatchFetch("http://replay/", {
      method: "POST",
      body: JSON.stringify({ after, through }),
    });
    if (!response.ok)
      throw new Error(`the replay failed: ${response.status} ${await response.text()}`);
    const result = await response.json();
    // Readings up to the hold were delivered live: replayed for their prices, never released.
    const replayed = result.replayed
      .filter(([, , , seq]) => seq > held && seq <= through)
      .map(([store, region, at]) => [store, region, at]);
    const keys = new Set(replayed.map((reading) => JSON.stringify(reading)));
    const movements = result.movements.filter(({ store, region, observed_at }) =>
      keys.has(JSON.stringify([store, region, observed_at])),
    );
    return {
      problems: [],
      statements: releaseStatements({ replayed, movements }),
      summary: `replayed ${result.readings} readings (${result.applied} applied) with seq ${after + 1} to ${through} on ${git("rev-parse", "HEAD")}, releasing what production's alerts cover of ${movements.length} price falls from seq ${held + 1} to ${through} under hold ${rowsOf(snapshot)[0].token}`,
    };
  } finally {
    await mf?.dispose();
    rmSync(temp, { recursive: true, force: true });
  }
}

async function main() {
  const [mode, ...args] = process.argv.slice(2);
  const read = (file) => JSON.parse(readFileSync(file, "utf8"));
  const sql = (statement) => console.log(`${statement.replace(/\s+/g, " ")};`);
  const refuse = (problems) => {
    for (const problem of problems) console.error(problem);
    if (problems.length > 0) process.exit(1);
  };
  if (mode === "hold" && args.length === 2 && args[0] !== "") {
    console.log(`${holdStatement(args[0], startOf(readFileSync(args[1], "utf8")))};`);
  } else if (mode === "marks" && args.length === 0) {
    sql(MARKS_SQL);
  } else if (mode === "snapshot" && args.length === 0) {
    sql(SNAPSHOT_SQL);
  } else if (mode === "end" && args.length === 0) {
    sql(LIFT_SQL);
    sql(SNAPSHOT_SQL);
  } else if (mode === "drained" && args.length === 2) {
    const found = uncaptured(read(args[0]), read(args[1]));
    refuse(found.map((mark) => `not captured: ${markKey(mark)}`));
    console.log("No success outside the capture since the earlier listing.");
  } else if (mode === "release" && args.length === 3) {
    const { problems, statements, summary } = await replayExports(...args);
    refuse(problems);
    console.log(`-- ${summary}`);
    for (const statement of statements) console.log(`${statement};`);
    console.error(summary);
  } else {
    console.error(
      "usage: alert-recovery.mjs hold <reason> <starting export> | marks | snapshot | end |\n" +
        "  drained <earlier> <later> | release <starting export> <ending export> <snapshot>",
    );
    process.exit(2);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
