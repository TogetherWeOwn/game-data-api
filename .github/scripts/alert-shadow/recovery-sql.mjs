// The recovery rehearsal's statements, owned by this checkout. They are the pinned candidate's reviewed
// scripts/alert-recovery.mjs statements, byte for byte: the replay job prints the candidate's own, and the apply phase
// refuses to start unless they equal these. The credentialed phases run only these, with values they computed or
// validated themselves. A release file from the replay job is data: it is applied only when it is exactly what
// renderRelease makes of its validated contents.
import { createHash } from "node:crypto";

export const CAPTURE_ROWS = 20_000;
const CHUNK = 200;
const RELEASED = "release:";
const DAY_MS = 86_400_000;

export const SNAPSHOT_SQL = `SELECT h.token, h.start_sha, h.start_after, h.held_after, h.lifted_through,
  c.seq, c.store, c.region, c.check_key, c.fetched_at, c.body_hash, c.part, c.reading
FROM price_alert_hold h LEFT JOIN price_input_capture c ON c.seq > h.start_after ORDER BY c.seq`;
export const LIFT_SQL = `UPDATE price_alert_hold SET lifted_through = (SELECT COALESCE(MAX(seq), 0) FROM price_input_capture)
WHERE lifted_through IS NULL`;
// as the candidate's CLI prints them: snapshot and end collapse whitespace, hold and release do not
export const oneLine = (statement) => `${statement.replace(/\s+/g, " ")};`;

const text = (value) => `'${value.replaceAll("'", "''")}'`;

// A starting export's digest and last capture seq, as the hold records them.
export function startOf(exportText) {
  const sha = createHash("sha256").update(exportText).digest("hex");
  const seqs = [
    ...exportText.matchAll(/^INSERT INTO "price_input_capture" \([^)]*\) VALUES\((\d+),/gm),
  ];
  return { sha, after: Math.max(0, ...seqs.map(([, seq]) => Number(seq))) };
}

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
const COLUMNS = [
  "id",
  "store",
  "product_id",
  "region",
  "currency",
  "previous_minor",
  "final_minor",
  "observed_at",
];

// a listed fall's fields, in the order the candidate's parseMovement writes them
const LISTED = [
  "id",
  "store",
  "region",
  "product_id",
  "currency",
  "previous_minor",
  "final_minor",
  "observed_at",
];

// The release statements for covered readings ([store, region, fetched_at]) and sorted movement rows, as the
// candidate's releaseStatements writes them.
export function releaseStatements(covered, rows) {
  const now = "unixepoch() * 1000";
  const statements = [];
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
    statements.push(
      `INSERT INTO price_alert_drops (id, store, product_id, region, currency, game_id, product_slug, previous_minor,
  final_minor, observed_at, held)
SELECT m.id, m.store, m.product_id, m.region, m.currency, m.game_id,
  (SELECT slug FROM store_product_slug WHERE store = m.store AND product_id = m.product_id),
  m.previous_minor, m.final_minor, m.observed_at, 1
FROM (SELECT ${COLUMNS.map((column) => `${field(column)} AS ${column}`).join(", ")},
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

const digest = (text) => createHash("sha256").update(text).digest("hex");

// Why a replay record (replay.json) and its release file may not authorize a release. The replay job writes them only
// when this returns nothing, and the apply job asks again with the job's own result, so a failed, skipped, cancelled or
// incomplete replay never releases, whatever files it left. Only an explicit "success" passes: an unset result is
// refused like any other. A stale export is refused only with exit 1, no output and a reason.
export function replayProblems(record, release, result) {
  const problems = [];
  if (result !== "success")
    problems.push(`the replay job's result is ${result || "missing"}, not success`);
  if (!record || typeof record !== "object") return [...problems, "no replay record"];
  if (record.status !== 0) problems.push(`the replay container exited ${record.status}`);
  for (const name of ["hold", "snapshot", "end"])
    if (record.codes?.[name] !== 0)
      problems.push(`the candidate's ${name} exited ${record.codes?.[name]}`);
  if (record.cases?.release?.code !== 0)
    problems.push(`the candidate's release exited ${record.cases?.release?.code}`);
  if (typeof release !== "string" || release === "" || record.releaseSha256 !== digest(release))
    problems.push("the release file is missing, empty or not the one the replay made");
  for (const name of ["stale-end", "stale-start"]) {
    const refusal = record.cases?.[name];
    const refused =
      refusal?.code === 1 &&
      refusal.sql === "" &&
      typeof refusal.error === "string" &&
      refusal.error.trim() !== "";
    if (!refused)
      problems.push(
        `the candidate did not refuse the ${name} export: exit ${refusal?.code}, output ${JSON.stringify(refusal?.sql)?.slice(0, 40)}`,
      );
  }
  return problems;
}

const SUMMARY =
  /^-- replayed (\d+) readings \((\d+) applied\) with seq (\d+) to (\d+) on ([0-9a-f]{40}), releasing what production's alerts cover of (\d+) price falls from seq (\d+) to (\d+) under hold ([0-9a-f]{32})\n/;
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;

// Why a release file from the replay job may not be applied, or its statements. hold is the live hold row and
// readings the live capture's whole readings (part 0) with their seq, both read from the site by this checkout;
// products are the rehearsal's own. The file must say it replayed exactly the readings from the hold's start to its
// lift on the pinned commit, release only falls of the rehearsal's products in readings the hold covered, and be,
// byte for byte, what releaseStatements makes of what it lists.
export function checkRelease(file, { hold, readings, commit, products }) {
  const problems = [];
  if (typeof file !== "string" || file.length > 1 << 20)
    return { problems: ["no release file under 1 MiB"] };
  if (!hold || !isCount(hold.lifted_through))
    return { problems: ["the site's hold is not lifted"] };
  const head = SUMMARY.exec(file);
  if (!head) return { problems: ["the release file does not start with the tool's summary"] };
  const [, count, applied, from, through, built, falls, heldFrom, heldThrough, token] = head;
  if (built !== commit) problems.push(`replayed on ${built}, not ${commit}`);
  if (token !== hold.token) problems.push(`names hold ${token}, not the site's ${hold.token}`);
  if (Number(from) !== hold.start_after + 1 || Number(through) !== hold.lifted_through)
    problems.push(
      `replayed seq ${from} to ${through}, not ${hold.start_after + 1} to ${hold.lifted_through}`,
    );
  // the replay worker's counts: each whole reading the hold's span holds, and those it applied (all but private ones)
  const span = new Map(
    readings
      .filter((r) => r.seq > hold.start_after && r.seq <= hold.lifted_through)
      .map((r) => [JSON.stringify([r.store, r.region, r.check_key, r.fetched_at, r.body_hash]), r]),
  );
  let open = 0;
  for (const r of span.values())
    try {
      if (!JSON.parse(r.reading).private) open += 1;
    } catch {
      open = NaN;
    }
  if (Number(count) !== span.size || Number(applied) !== open)
    problems.push(
      `says it replayed ${count} readings (${applied} applied), not the site's ${span.size} (${open} not private)`,
    );
  if (Number(heldFrom) !== hold.held_after + 1 || Number(heldThrough) !== hold.lifted_through)
    problems.push(
      `released seq ${heldFrom} to ${heldThrough}, not ${hold.held_after + 1} to ${hold.lifted_through}`,
    );
  const literals = [...file.matchAll(/json_each\('((?:[^']|'')*)'\)/g)].map(([, t]) =>
    t.replaceAll("''", "'"),
  );
  let parsed;
  try {
    parsed = literals.map((t) => JSON.parse(t));
  } catch {
    return { problems: [...problems, "a listed value is not JSON"] };
  }
  const covered = [];
  const rows = [];
  for (const value of parsed) {
    if (!Array.isArray(value)) return { problems: [...problems, "a listed value is not a list"] };
    if (value.every((v) => Array.isArray(v))) covered.push(...value);
    else if (value.every((v) => v && typeof v === "object" && !Array.isArray(v))) rows.push(value);
    else return { problems: [...problems, "a list mixes readings and falls"] };
  }
  // each movement list appears three times (drop, release record, unhold); keep one copy of each chunk
  const chunks = rows.filter((_, i) => i % 3 === 0).flat();
  const want = readings
    .filter((r) => r.seq > hold.held_after && r.seq <= hold.lifted_through)
    .map((r) => JSON.stringify([r.store, r.region, r.fetched_at]));
  const got = covered.map((c) => JSON.stringify(c));
  if (JSON.stringify([...got].sort()) !== JSON.stringify([...want].sort()))
    problems.push(`covers readings ${got.join(" ")}, not the hold's ${want.join(" ")}`);
  const at = new Set(got);
  for (const m of chunks) {
    const ok =
      JSON.stringify(Object.keys(m)) === JSON.stringify(LISTED) &&
      m.store === "steam" &&
      m.region === "us" &&
      m.currency === "USD" &&
      products.includes(m.product_id) &&
      isCount(m.previous_minor) &&
      isCount(m.final_minor) &&
      m.final_minor < m.previous_minor &&
      at.has(JSON.stringify([m.store, m.region, m.observed_at])) &&
      m.id ===
        `${RELEASED}${JSON.stringify([m.store, m.region, m.currency, m.product_id, m.observed_at])}`;
    if (!ok)
      problems.push(`not a fall the rehearsal can release: ${JSON.stringify(m).slice(0, 200)}`);
  }
  const ids = chunks.map((m) => m.id);
  if (JSON.stringify(ids) !== JSON.stringify([...new Set(ids)].sort()))
    problems.push("the falls are not unique and sorted by id");
  if (chunks.length !== Number(falls)) problems.push(`lists ${chunks.length} falls, says ${falls}`);
  if (problems.length) return { problems };
  const statements = releaseStatements(covered, chunks);
  const rendered = `${head[0]}${statements.map((s) => `${s};\n`).join("")}`;
  if (rendered !== file) return { problems: ["the file is not exactly the reviewed statements"] };
  return { problems: [], statements, falls: chunks };
}
