// The operator steps of a price alert hold (docs/operations/10_deployments.md, "Holding price alerts").
//   node scripts/alert-recovery.mjs hold <reason>                SQL that starts a hold, failing once capture is at its cap,
//                                                                and reads the capture's last seq at that moment
//   node scripts/alert-recovery.mjs marks                        SQL listing every success a non-capturing build wrote
//   node scripts/alert-recovery.mjs drained <earlier> <later>    exit 1 if <later> holds a success <earlier> does not
//   node scripts/alert-recovery.mjs snapshot                     SQL listing every capture row in one statement
//   node scripts/alert-recovery.mjs end                          SQL that ends the hold and takes the last snapshot at once
//   node scripts/alert-recovery.mjs release <starting export> <ending export> <hold> <snapshot>
//       replays the captured readings on this checkout and prints SQL that releases the drops the replay raised, or
//       exits 1, printing no SQL, when the exports and the snapshot disagree
// The exports are `wrangler d1 export` files and the other JSON arguments `wrangler d1 execute --json` outputs. The
// release SQL is for `wrangler d1 execute --file` and may be rerun, run beside another pass, or rerun after it stopped
// partway.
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

// The capture as one statement sees it: each row's identity, the length of its reading and, on part 0, its reading's
// part count. The snapshot is this listing taken from production; release takes it again from each export.
export const SNAPSHOT_SQL = `SELECT seq, store, region, check_key, fetched_at, body_hash, part, length(reading) AS size,
  CASE WHEN part = 0 THEN COALESCE(json_extract(reading, '$.parts'), 1) END AS parts
FROM price_input_capture ORDER BY seq`;

// Past the cap the id is 0, which price_alert_hold's CHECK (id = 1) refuses, so the statement fails rather than hold.
export const holdStatement = (reason) => `INSERT INTO price_alert_hold (id, since, reason)
SELECT CASE WHEN (SELECT COALESCE(MAX(seq), 0) FROM price_input_capture) < ${CAPTURE_ROWS} THEN 1 ELSE 0 END,
  unixepoch() * 1000, ${text(reason)}`;

// Run with the hold or its end in one command, so no reading commits between them.
export const HELD_AFTER_SQL = "SELECT COALESCE(MAX(seq), 0) AS held_after FROM price_input_capture";

const LISTED = [
  "seq",
  "store",
  "region",
  "check_key",
  "fetched_at",
  "body_hash",
  "part",
  "size",
  "parts",
];
const listed = (row) => JSON.stringify(LISTED.map((column) => row[column] ?? null));

// Why the exports cannot stand for the capture the snapshot saw: [] when the ending export holds exactly the snapshot's
// rows up to its last seq, the starting export holds exactly the ending export's rows up to its own last seq, every
// reading is whole, and capture is under its cap. Rows are compared by seq, identity and reading length, so seq may
// have gaps. Taken in one statement, the snapshot sees each reading all or none; rows after it are later arrivals.
// held: the capture's last seq when the hold began. Every reading after it committed under the hold, and every one up to
// it was delivered live, so the starting export must come first: a reading between them would be held and never
// replayed. Returns the replay range too: after = the starting export's last seq, through = the snapshot's.
export function mismatched(snapshot, start, end, held) {
  const problems = [];
  const bySeq = (rows, name) => {
    const map = new Map();
    for (const row of rows) {
      if (!isCount(row?.seq) || row.seq === 0) problems.push(`${name} has a row without a seq`);
      else if (map.has(row.seq)) problems.push(`${name} repeats seq ${row.seq}`);
      else map.set(row.seq, row);
    }
    return map;
  };
  const taken = bySeq(rowsOf(snapshot), "the snapshot");
  const ending = bySeq(rowsOf(end), "the ending export");
  const starting = bySeq(rowsOf(start), "the starting export");
  const through = Math.max(0, ...taken.keys());
  const after = Math.max(0, ...starting.keys());
  if (through >= CAPTURE_ROWS) {
    problems.push(
      `capture is at its cap: seq ${through} >= ${CAPTURE_ROWS}, so later readings were not captured`,
    );
  }
  if (after > through)
    problems.push(`the starting export reaches seq ${after}, past the snapshot's ${through}`);
  if (!isCount(held)) problems.push("the hold output needs held_after");
  else if (after > held)
    problems.push(
      `the starting export reaches seq ${after}, past seq ${held} where the hold began`,
    );
  else if (held > through)
    problems.push(`the snapshot ends at seq ${through}, before the hold began`);
  const compare = (expected, actual, upTo, names) => {
    for (const [seq, row] of expected) {
      if (seq > upTo) continue;
      if (!actual.has(seq)) problems.push(`${names[1]} lacks seq ${seq}, which ${names[0]} holds`);
      else if (listed(actual.get(seq)) !== listed(row))
        problems.push(
          `seq ${seq} differs: ${names[0]} ${listed(row)}, ${names[1]} ${listed(actual.get(seq))}`,
        );
    }
    for (const seq of actual.keys())
      if (seq <= upTo && !expected.has(seq))
        problems.push(`${names[1]} holds seq ${seq}, which ${names[0]} does not`);
  };
  compare(taken, ending, through, ["the snapshot", "the ending export"]);
  compare(ending, starting, after, ["the ending export", "the starting export"]);
  const readings = new Map();
  for (const row of taken.values()) {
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
    const total = rowsOfReading.find(({ part }) => part === 0)?.parts;
    const found = rowsOfReading.map(({ part }) => part).sort((a, b) => a - b);
    const whole =
      isCount(total) && found.length === total && found.every((part, index) => part === index);
    if (!whole)
      problems.push(`reading ${key} has parts [${found}] of ${total ?? "an unknown count"}`);
    if (
      rowsOfReading.some(({ seq }) => seq <= after) &&
      rowsOfReading.some(({ seq }) => seq > after)
    )
      problems.push(`reading ${key} is split by the starting export's last seq ${after}`);
  }
  return { problems, after, through };
}

const TEXT = ["store", "region", "product_id", "currency", "game_id"];
const NUMBERS = ["previous_minor", "final_minor", "observed_at"];
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;

function parseDrop(drop) {
  for (const field of TEXT) {
    if (typeof drop?.[field] !== "string" || (field !== "game_id" && drop[field] === "")) {
      throw new Error(`a drop needs text ${field}: ${JSON.stringify(drop)}`);
    }
  }
  if (drop.product_slug !== null && typeof drop.product_slug !== "string") {
    throw new Error(`a drop's product_slug is text or null: ${JSON.stringify(drop)}`);
  }
  for (const field of NUMBERS) {
    if (!isCount(drop[field]))
      throw new Error(`a drop needs a whole ${field}: ${JSON.stringify(drop)}`);
  }
  const {
    store,
    region,
    product_id,
    currency,
    game_id,
    product_slug,
    previous_minor,
    final_minor,
    observed_at,
  } = drop;
  // One drop per product in a reading, so a pass with a different answer for the reading cannot queue a second.
  const id = `${RELEASED}${JSON.stringify([store, region, currency, product_id, observed_at])}`;
  return {
    id,
    store,
    region,
    product_id,
    currency,
    game_id,
    product_slug,
    previous_minor,
    final_minor,
    observed_at,
  };
}

const text = (value) => `'${value.replaceAll("'", "''")}'`;

// replayed: the [store, region, fetched_at] of each reading the replay covered. drops: the drops it raised, as the live
// table's columns. The live build's own held drops for those readings are replaced by the replay's; drops of readings
// the replay did not cover stay held until a pass covers them or they expire.
export function releaseStatements({ replayed, drops }) {
  const readings = new Set(replayed.map((reading) => JSON.stringify(reading)));
  const rows = drops.map(parseDrop).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const { store, region, observed_at } of rows) {
    if (!readings.has(JSON.stringify([store, region, observed_at])))
      throw new Error(`a drop at ${store} ${region} ${observed_at} is not from a replayed reading`);
  }
  if (new Set(rows.map(({ id }) => id)).size !== rows.length) {
    throw new Error("a replay raises at most one drop per product in a reading");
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
  const columns = Object.keys(rows[0] ?? {});
  for (let start = 0; start < rows.length; start += CHUNK) {
    const list = `json_each(${text(JSON.stringify(rows.slice(start, start + CHUNK)))})`;
    const ids = `SELECT json_extract(value, '$.id') FROM ${list}`;
    // Inserted held, recorded, then released: the drain sees a drop only once its release is recorded, and a
    // recorded release is never inserted again, so a rerun cannot queue a drop the drain already sent.
    statements.push(
      `INSERT INTO price_alert_drops (${columns.join(", ")}, held)
SELECT ${columns.map((column) => `json_extract(value, '$.${column}')`).join(", ")}, 1 FROM ${list}
WHERE json_extract(value, '$.observed_at') >= ${now} - ${DAY_MS}
  AND json_extract(value, '$.id') NOT IN (SELECT id FROM price_alert_release)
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
// replays the captured readings after the starting export, up to the snapshot, on this checkout's price writes. An
// export cut short loses its indexes and triggers, which come last, so the schema check also refuses a cut file.
async function replayExports(startFile, endFile, holdFile, snapshotFile) {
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
  const held = rowsOf(JSON.parse(readFileSync(holdFile, "utf8"))).find(
    (row) => row?.held_after !== undefined,
  )?.held_after;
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
    const {
      problems: differ,
      after,
      through,
    } = mismatched(snapshot, await all("DB", SNAPSHOT_SQL), await all("END", SNAPSHOT_SQL), held);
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
      .filter(([, , , seq]) => seq > held)
      .map(([store, region, at]) => [store, region, at]);
    const keys = new Set(replayed.map((reading) => JSON.stringify(reading)));
    const drops = result.drops.filter(({ store, region, observed_at }) =>
      keys.has(JSON.stringify([store, region, observed_at])),
    );
    return {
      problems: [],
      statements: releaseStatements({ replayed, drops }),
      summary: `replayed ${result.readings} readings (${result.applied} applied) with seq ${after + 1} to ${through} on ${git("rev-parse", "HEAD")}, releasing ${drops.length} drops from seq ${held + 1}`,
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
  if (mode === "hold" && args.length === 1 && args[0] !== "") {
    console.log(`${holdStatement(args[0])};`);
    sql(HELD_AFTER_SQL);
  } else if (mode === "marks" && args.length === 0) {
    sql(MARKS_SQL);
  } else if (mode === "snapshot" && args.length === 0) {
    sql(SNAPSHOT_SQL);
  } else if (mode === "end" && args.length === 0) {
    console.log("DELETE FROM price_alert_hold;");
    sql(SNAPSHOT_SQL);
  } else if (mode === "drained" && args.length === 2) {
    const found = uncaptured(read(args[0]), read(args[1]));
    refuse(found.map((mark) => `not captured: ${markKey(mark)}`));
    console.log("No success outside the capture since the earlier listing.");
  } else if (mode === "release" && args.length === 4) {
    const { problems, statements, summary } = await replayExports(...args);
    refuse(problems);
    console.log(`-- ${summary}`);
    for (const statement of statements) console.log(`${statement};`);
    console.error(summary);
  } else {
    console.error(
      "usage: alert-recovery.mjs hold <reason> | marks | snapshot | end | drained <earlier> <later> |\n" +
        "  release <starting export> <ending export> <hold> <snapshot>",
    );
    process.exit(2);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
