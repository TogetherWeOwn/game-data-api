// The operator steps of a price alert hold (docs/operations/10_deployments.md, "Holding price alerts").
//   node scripts/alert-recovery.mjs marks                       SQL listing every success a non-capturing build wrote
//   node scripts/alert-recovery.mjs drained <earlier> <later>   exit 1 if <later> holds a success <earlier> does not
//   node scripts/alert-recovery.mjs release <replay.json>       SQL that releases the drops a verified replay raised
// <earlier> and <later> are `wrangler d1 execute --json` outputs of the marks SQL. The release SQL is for
// `wrangler d1 execute --file` and may be rerun, run beside another pass, or rerun after it stopped partway.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DAY_MS = 86_400_000;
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
  const [mode, ...files] = process.argv.slice(2);
  const read = (file) => JSON.parse(readFileSync(file, "utf8"));
  if (mode === "marks" && files.length === 0) {
    console.log(`${MARKS_SQL.replace(/\s+/g, " ")};`);
  } else if (mode === "drained" && files.length === 2) {
    const found = uncaptured(read(files[0]), read(files[1]));
    for (const mark of found) console.error(`not captured: ${markKey(mark)}`);
    if (found.length > 0) process.exit(1);
    console.log("No success outside the capture since the earlier listing.");
  } else if (mode === "release" && files.length === 1) {
    for (const statement of releaseStatements(read(files[0]))) console.log(`${statement};`);
  } else {
    console.error(
      "usage: alert-recovery.mjs marks | drained <earlier.json> <later.json> | release <replay.json>",
    );
    process.exit(2);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
