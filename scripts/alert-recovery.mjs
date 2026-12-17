// The operator steps of a price alert hold (docs/operations/10_deployments.md, "Holding price alerts").
//   node scripts/alert-recovery.mjs hold <reason>                SQL that starts a hold, failing once capture is at its cap
//   node scripts/alert-recovery.mjs marks                        SQL listing every success a non-capturing build wrote
//   node scripts/alert-recovery.mjs drained <earlier> <later>    exit 1 if <later> holds a success <earlier> does not
//   node scripts/alert-recovery.mjs snapshot                     SQL reading the capture's MAX(seq) and COUNT(*) at once
//   node scripts/alert-recovery.mjs parts                        SQL listing each capture row and its reading's parts
//   node scripts/alert-recovery.mjs complete <parts> <snapshot>  exit 1 unless an export holds every capture row
//   node scripts/alert-recovery.mjs release <replay.json> <parts> <snapshot>
//                                                                SQL that releases the drops a verified replay raised
// Every JSON argument but replay.json is a `wrangler d1 execute --json` output. The release SQL is for
// `wrangler d1 execute --file` and may be rerun, run beside another pass, or rerun after it stopped partway.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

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

export const SNAPSHOT_SQL =
  "SELECT COALESCE(MAX(seq), 0) AS max_seq, COUNT(*) AS row_count FROM price_input_capture";
export const PARTS_SQL = `SELECT seq, store, region, check_key, fetched_at, body_hash, part,
  CASE WHEN part = 0 THEN COALESCE(json_extract(reading, '$.parts'), 1) END AS parts
FROM price_input_capture ORDER BY seq`;

// Past the cap the id is 0, which price_alert_hold's CHECK (id = 1) refuses, so the statement fails rather than hold.
export const holdStatement = (reason) => `INSERT INTO price_alert_hold (id, since, reason)
SELECT CASE WHEN (SELECT COALESCE(MAX(seq), 0) FROM price_input_capture) < ${CAPTURE_ROWS} THEN 1 ELSE 0 END,
  unixepoch() * 1000, ${text(reason)}`;

// Why an export cannot stand for the capture: [] when it holds exactly the rows the snapshot counted, up to its
// MAX(seq), with every reading whole. Taken in one statement, the snapshot sees each reading all or none, and a later
// commit gets a higher seq, so an export taken after it is cut at its MAX(seq). seq may have gaps: rows are counted.
export function incomplete(parts, snapshot) {
  const [taken] = rowsOf(snapshot);
  const max = taken?.max_seq;
  const count = taken?.row_count;
  if (!isCount(max) || !isCount(count)) return ["the snapshot needs max_seq and row_count"];
  const problems = [];
  if (max >= CAPTURE_ROWS) {
    problems.push(
      `capture is at its cap: MAX(seq) ${max} >= ${CAPTURE_ROWS}, so later readings were not captured`,
    );
  }
  const rows = rowsOf(parts).filter(({ seq }) => seq <= max);
  if (rows.length !== count) {
    problems.push(
      `the export holds ${rows.length} capture rows up to seq ${max}, the snapshot counted ${count}`,
    );
  }
  const readings = new Map();
  for (const row of rows) {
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
  }
  return problems;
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

// after: the highest capture seq the replay's start export holds. through: the highest seq it replayed.
// drops: the drops the known-good build raised in the replay, as the live table's columns.
export function releaseStatements({ after, through, drops }) {
  if (!isCount(after) || !isCount(through) || through < after) {
    throw new Error("after and through are the replayed capture seq range, after <= through");
  }
  if (through >= CAPTURE_ROWS)
    throw new Error(`capture is at its cap: seq ${through} >= ${CAPTURE_ROWS}`);
  const rows = drops.map(parseDrop);
  if (new Set(rows.map(({ id }) => id)).size !== rows.length) {
    throw new Error("a replay raises at most one drop per product in a reading");
  }
  const now = "unixepoch() * 1000";
  // The live build's own held drops for a replayed reading are replaced by the replay's; drops of readings the replay
  // did not see stay held until a pass covers them or they expire.
  const statements = [
    `DELETE FROM price_alert_drops WHERE held = 1 AND substr(id, 1, ${RELEASED.length}) <> '${RELEASED}'
  AND EXISTS (SELECT 1 FROM price_input_capture c WHERE c.seq > ${after} AND c.seq <= ${through}
    AND c.store = price_alert_drops.store AND c.region = price_alert_drops.region
    AND c.fetched_at = price_alert_drops.observed_at)`,
  ];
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

function main() {
  const [mode, ...args] = process.argv.slice(2);
  const read = (file) => JSON.parse(readFileSync(file, "utf8"));
  const sql = (statement) => console.log(`${statement.replace(/\s+/g, " ")};`);
  const refuse = (problems) => {
    for (const problem of problems) console.error(problem);
    if (problems.length > 0) process.exit(1);
  };
  if (mode === "hold" && args.length === 1 && args[0] !== "") {
    console.log(`${holdStatement(args[0])};`);
  } else if (mode === "marks" && args.length === 0) {
    sql(MARKS_SQL);
  } else if (mode === "snapshot" && args.length === 0) {
    sql(SNAPSHOT_SQL);
  } else if (mode === "parts" && args.length === 0) {
    sql(PARTS_SQL);
  } else if (mode === "drained" && args.length === 2) {
    const found = uncaptured(read(args[0]), read(args[1]));
    refuse(found.map((mark) => `not captured: ${markKey(mark)}`));
    console.log("No success outside the capture since the earlier listing.");
  } else if (mode === "complete" && args.length === 2) {
    refuse(incomplete(read(args[0]), read(args[1])));
    console.log("The export holds every capture row the snapshot counted, each reading whole.");
  } else if (mode === "release" && args.length === 3) {
    const replay = read(args[0]);
    const snapshot = read(args[2]);
    const problems = incomplete(read(args[1]), snapshot);
    if (replay.through !== rowsOf(snapshot)[0]?.max_seq) {
      problems.push(
        `the replay ran through seq ${replay.through}, the snapshot's MAX(seq) is ${rowsOf(snapshot)[0]?.max_seq}`,
      );
    }
    refuse(problems);
    for (const statement of releaseStatements(replay)) console.log(`${statement};`);
  } else {
    console.error(
      "usage: alert-recovery.mjs hold <reason> | marks | snapshot | parts | drained <earlier> <later> |\n" +
        "  complete <parts> <snapshot> | release <replay.json> <parts> <snapshot>",
    );
    process.exit(2);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
