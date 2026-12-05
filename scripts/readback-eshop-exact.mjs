#!/usr/bin/env node
// Read-only receipt and pass rule for the eShop GB and DE exact-price batches.
//
// For each region it takes the newest settled `eshop:exact:<region>` reservation (the 50-ID batch
// the home line was asked to read), the stored price rows and the archived Nintendo responses, and
// classifies every requested ID as priced, unavailable (with Nintendo's own `sales_status`),
// no_price, omitted (Nintendo did not answer it) or rejected (answered, but not stored). It fails
// a region when an ID is neither exact nor a stored unavailable or no_price row, when the exact
// share falls below a floor, when the recorded candidate count contradicts the batch, or when the
// list route and the single-product route disagree. Nothing is written: D1 takes SELECT only, R2 and
// the API are read with GET.
//
// `candidates` is the deferred-ID count on the listing page that reserved the batch (the first
// eligible page of the sweep wins), not a region-wide total; the receipt names it `candidatesScope`.
// A row counts only when the latest read confirmed it (`checkedAt` at or after that read). Run it
// after a sweep's exact read has settled: from a new sweep's start until its read lands the
// reservation is gone or unsettled and the script exits 2 rather than reading stale state.
//
//   GDA_API_KEY=gda_live_... CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... \
//     node scripts/readback-eshop-exact.mjs --sha <40 hex> [--floor 0.8] [--regions gb,de]
//
// Exit 0: every region passes. Exit 1: a region fails (the receipt is still printed).
// Exit 2: bad usage or an unreadable source (no receipt).
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";

export const BATCH_LIMIT = 50;
/**
 * Lowest exact share (priced / requested) a region may show. The 2026-12-05 baseline is DE 42/47
 * (89.4%) and GB 40/45 (88.9%); the five residue IDs per region are stored terminal rows. 80% lets
 * a full batch carry up to ten of them, about twice today's residue, and still fails a collapse
 * such as 42 exact falling to 1.
 */
export const EXACT_FLOOR = 0.8;
const API_ORIGIN = "https://game-data-api-production.5150.workers.dev";
const DATABASE_ID = "a1dd15f5-a442-4fb8-8f1e-96eac721ce29";
const BUCKET = "game-data-api-production-data";
const CLOUDFLARE = "https://api.cloudflare.com/client/v4";
const MAX_RAW_BYTES = 1024 * 1024;
const MAX_RAW_OBJECTS = 20;
const NSUID = /^7\d{13}$/;
const MARKETS = {
  gb: { country: "GB", lang: "en", currency: "GBP" },
  de: { country: "DE", lang: "de", currency: "EUR" },
};
const UNAVAILABLE = new Set(["not_found", "unreleased", "sales_termination"]);
const SELLING = new Set(["onsale", "preorder"]);

class ReadbackError extends Error {}

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const checkKey = (region) => `eshop:exact:${region}`;
const rawKeyPattern = (region) => new RegExp(`^raw/eshop/${region}/eshop_exact_${region}/[0-9a-f]{64}\\.json$`);

/** Nintendo's `raw_value` as minor units, or NaN when it is not a plain decimal. */
function minor(value) {
  return typeof value === "string" && /^\d{1,8}(?:\.\d{1,2})?$/.test(value) ? Math.round(Number(value) * 100) : Number.NaN;
}

/** The price API body, which page-read may hand back wrapped in the viewer's `<pre>`. */
function priceBody(body) {
  let text = body;
  if (text.trimStart().startsWith("<")) {
    const open = /<pre(?=[\s>])/i.exec(text);
    const start = open === null ? -1 : text.indexOf(">", open.index + open[0].length);
    const end = start === -1 ? -1 : text.search(/<\/pre>/i);
    if (start === -1 || end < start) throw new ReadbackError("an archived response has no readable body");
    text = text
      .slice(start + 1, end)
      .replaceAll("&quot;", '"')
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&");
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ReadbackError("an archived response is not JSON");
  }
  if (!isRecord(json) || !Array.isArray(json.prices)) throw new ReadbackError("an archived response has no prices");
  return json;
}

/** Archive object -> Map of title id -> entry (or null when Nintendo listed the id twice). */
export function archivedEntries(archive, region) {
  let parsed;
  try {
    parsed = JSON.parse(archive);
  } catch {
    throw new ReadbackError("an archive object is not JSON");
  }
  if (!Array.isArray(parsed) || parsed.length !== 1 || !isRecord(parsed[0]) || typeof parsed[0].url !== "string" || typeof parsed[0].body !== "string") {
    throw new ReadbackError("an archive object is not one stored response");
  }
  const json = priceBody(parsed[0].body);
  if (json.country !== MARKETS[region].country || json.personalized !== false) throw new ReadbackError("an archived response is for another market");
  const entries = new Map();
  for (const entry of json.prices) {
    if (!isRecord(entry) || (typeof entry.title_id !== "number" && typeof entry.title_id !== "string")) continue;
    const id = String(entry.title_id);
    entries.set(id, entries.has(id) ? null : entry);
  }
  return { url: parsed[0].url, entries };
}

/** The reservation's request: the ids it asked Nintendo about, validated like the ingest planner. */
export function reservedRequest(job, region) {
  const market = MARKETS[region];
  if (!isRecord(job) || job.region !== region || !isRecord(job.entry) || typeof job.entry.url !== "string") {
    throw new ReadbackError(`${region}: the reservation is not an exact-price job`);
  }
  let url;
  try {
    url = new URL(job.entry.url);
  } catch {
    throw new ReadbackError(`${region}: the reservation does not hold a valid price request`);
  }
  const ids = (url.searchParams.get("ids") ?? "").split(",");
  if (
    url.origin + url.pathname !== "https://api.ec.nintendo.com/v1/price" ||
    url.searchParams.get("country") !== market.country ||
    url.searchParams.get("lang") !== market.lang ||
    ids.length < 1 ||
    ids.length > BATCH_LIMIT ||
    new Set(ids).size !== ids.length ||
    !ids.every((id) => NSUID.test(id))
  ) {
    throw new ReadbackError(`${region}: the reservation does not hold a valid price request`);
  }
  const { candidates } = job;
  return { url: job.entry.url, ids, candidates: Number.isSafeInteger(candidates) && candidates >= 0 ? candidates : null };
}

/** The stored row of an id as the API shows it, without the per-request age. */
function normalized(offer) {
  return { ...offer, checked_ago_seconds: undefined };
}

/**
 * The regular and final price the parser stores for an archived answer read at `readAt`: the sale
 * price only while its window covers the read. Null for anything the parser would reject.
 */
function expectedFinal(entry, market, readAt) {
  const regular = entry.regular_price;
  if (!isRecord(regular) || regular.currency !== market.currency) return null;
  const initial = minor(regular.raw_value);
  if (!(initial > 0)) return null;
  const discount = entry.discount_price;
  if (discount == null) return { initial, final: initial };
  if (!isRecord(discount) || discount.currency !== market.currency) return null;
  const sale = minor(discount.raw_value);
  const time = (value) => (typeof value === "string" && !Number.isNaN(Date.parse(value)) ? Date.parse(value) : null);
  const start = time(discount.start_datetime);
  const end = time(discount.end_datetime);
  if ((discount.start_datetime != null && start === null) || (discount.end_datetime != null && end === null) || Number.isNaN(sale)) return null;
  const active = (start === null || start <= readAt) && (end === null || end > readAt);
  return { initial, final: active ? sale : initial };
}

/**
 * Classifies every requested id. `rawAt(sourceRef)` returns the entries of the archive a stored row
 * points to; `latest` holds the entries of the newest read of the batch.
 */
export function classify({ region, requested, items, latest, checkedAtMs, rawAt }) {
  const market = MARKETS[region];
  const byId = new Map(items.map((item) => [item.productId, item]));
  const receipt = { priced: [], unavailable: [], noPrice: [], omitted: [], rejected: [], unexplained: [] };
  const why = (id, reason) => receipt.unexplained.push({ id, reason });
  for (const id of requested) {
    const item = byId.get(id);
    const row = item?.prices?.find((offer) => offer.region === region && offer.provenance?.fetchStep === "home_proxy");
    // A stored row counts only if the latest read confirmed it. The Worker keeps an ID's older
    // confirmation when a later read omits or rejects it, so an old terminal row proves nothing.
    if (row === undefined || !(Date.parse(row.checkedAt) >= checkedAtMs)) {
      if (latest.get(id) === undefined) receipt.omitted.push(id);
      else receipt.rejected.push(id);
      continue;
    }
    const ref = row.provenance.sourceRef;
    // Only archives of this market's exact reads were loaded, so any other reference finds nothing.
    const entry = typeof ref === "string" ? rawAt(ref)?.get(id) : undefined;
    if (!isRecord(entry)) {
      why(id, "stored row has no archived Nintendo answer");
      continue;
    }
    if (row.provenance.storeUrl !== `https://ec.nintendo.com/${market.country}/${market.lang}/titles/${id}`) {
      why(id, "stored row links to another product page");
      continue;
    }
    const status = entry.sales_status;
    if (row.status === "unavailable") {
      if (UNAVAILABLE.has(status)) receipt.unavailable.push({ id, salesStatus: status, sourceRef: ref });
      else why(id, `stored unavailable but Nintendo said ${String(status)}`);
    } else if (row.status === "no_price") {
      const regular = entry.regular_price;
      const empty = regular == null || (isRecord(regular) && regular.currency === market.currency && minor(regular.raw_value) === 0);
      if (SELLING.has(status) && empty) receipt.noPrice.push(id);
      else why(id, "stored no_price but Nintendo showed a price or a terminal status");
    } else if (row.status === "priced") {
      const finalMinor = expectedFinal(entry, market, Date.parse(row.provenance.fetchedAt));
      if (
        !SELLING.has(status) ||
        finalMinor === null ||
        row.price?.currency !== market.currency ||
        row.price.initialMinor !== finalMinor.initial ||
        row.price.finalMinor !== finalMinor.final
      ) {
        why(id, "stored price differs from the archived Nintendo answer");
      } else {
        receipt.priced.push(id);
      }
    } else {
      why(id, `stored status ${String(row.status)}`);
    }
  }
  return receipt;
}

/**
 * The pass rule for one region receipt. Returns the reasons it fails (empty when it passes).
 */
export function evaluate(receipt, floor = EXACT_FLOOR) {
  const failures = [];
  const { requested, summary, candidates } = receipt;
  if (summary.omitted > 0) failures.push(`${summary.omitted} requested IDs were omitted by Nintendo`);
  if (summary.rejected > 0) failures.push(`${summary.rejected} requested IDs were rejected and not stored`);
  if (receipt.unexplained.length > 0) failures.push(`${receipt.unexplained.length} requested IDs are neither exact nor a stored unavailable or no_price row`);
  if (requested === 0 || summary.priced / requested < floor) {
    failures.push(`exact share ${summary.priced}/${requested} is below the floor of ${floor}`);
  }
  if (candidates === null) {
    failures.push("the reservation records no candidate count, so a truncated batch could not be seen");
  } else if (candidates < requested) {
    failures.push(`the reservation records ${candidates} candidates for ${requested} requested IDs`);
  } else if (candidates > requested && requested < BATCH_LIMIT) {
    failures.push(`${candidates - requested} candidates were left out of a batch of ${requested}, below the ${BATCH_LIMIT}-ID limit`);
  }
  for (const { id, reason } of receipt.routeMismatches) failures.push(`${id}: ${reason}`);
  return failures;
}

/** Reads one region's receipt through `io` (see `liveIo`). */
export async function regionReceipt(io, region) {
  const market = MARKETS[region];
  const [reservation] = await io.query(
    `SELECT name, sweep_at, job, settled_at FROM ingest_followup
     WHERE store = 'eshop' AND region = ?1 AND sweep = 'full' AND settled_at IS NOT NULL AND json_extract(job, '$.entry.key') = ?2
     ORDER BY sweep_at DESC LIMIT 1`,
    [region, checkKey(region)],
  );
  if (reservation === undefined) throw new ReadbackError(`${region}: no settled exact-price reservation`);
  let job;
  try {
    job = JSON.parse(reservation.job);
  } catch {
    throw new ReadbackError(`${region}: the reservation job is not JSON`);
  }
  const request = reservedRequest(job, region);
  const [check] = await io.query(
    "SELECT last_success_at, body_hash FROM price_check WHERE store = 'eshop' AND region = ?1 AND check_key = ?2",
    [region, checkKey(region)],
  );
  if (check === undefined || !/^[0-9a-f]{64}$/.test(check.body_hash ?? "") || !Number.isSafeInteger(check.last_success_at)) {
    throw new ReadbackError(`${region}: no confirmed exact-price read`);
  }
  if (!(check.last_success_at >= reservation.sweep_at && check.last_success_at <= reservation.settled_at)) {
    throw new ReadbackError(`${region}: the latest confirmation does not belong to the newest settled reservation`);
  }
  const latestKey = `raw/eshop/${region}/eshop_exact_${region}/${check.body_hash}.json`;
  const latest = archivedEntries(await io.readRaw(latestKey), region);
  if (latest.url !== request.url) throw new ReadbackError(`${region}: the archived read is not the reserved request`);

  const archives = new Map([[latestKey, latest.entries]]);
  const rawAt = (ref) => archives.get(ref);
  const list = await io.get(`/v1/prices/eshop?${new URLSearchParams({ region, ids: request.ids.join(",") })}`);
  if (list.region !== region || !isDeepStrictEqual(list.items?.map(({ productId }) => productId), request.ids)) {
    throw new ReadbackError(`${region}: the list route did not return the requested IDs in order`);
  }
  // Load every archive a stored row points to before classifying: rows keep the archive of the
  // read that last changed them, which can be older than the latest batch read.
  const pattern = rawKeyPattern(region);
  const refs = new Set(
    list.items.flatMap(({ prices }) => (prices ?? []).map((offer) => offer.provenance?.sourceRef)).filter((ref) => typeof ref === "string" && pattern.test(ref)),
  );
  if (refs.size > MAX_RAW_OBJECTS) throw new ReadbackError(`${region}: stored rows point to ${refs.size} archive objects`);
  for (const ref of refs) {
    if (!archives.has(ref)) archives.set(ref, archivedEntries(await io.readRaw(ref), region).entries);
  }

  const classes = classify({ region, requested: request.ids, items: list.items, latest: latest.entries, checkedAtMs: check.last_success_at, rawAt });
  const byId = new Map(list.items.map((item) => [item.productId, item]));
  // The single-product route must show what the list shows, for one id of each stored class.
  const sample = [classes.priced[0], classes.unavailable[0]?.id, classes.noPrice[0]].filter((id) => id !== undefined);
  const routeMismatches = [];
  for (const id of sample) {
    const single = await io.get(`/v1/prices/eshop/${id}?region=${region}`);
    const expected = byId.get(id).prices.map(normalized);
    if (single.productId !== id || !isDeepStrictEqual(single.prices?.map(normalized), expected)) {
      routeMismatches.push({ id, reason: "the single-product route differs from the list route" });
    }
  }

  const receipt = {
    region,
    currency: market.currency,
    reservation: { name: reservation.name, sweepAt: new Date(reservation.sweep_at).toISOString(), settledAt: new Date(reservation.settled_at).toISOString() },
    confirmedAt: new Date(check.last_success_at).toISOString(),
    archive: latestKey,
    candidates: request.candidates,
    candidatesScope: "deferred IDs on the listing page that reserved the batch",
    requested: request.ids.length,
    beyondBatch: request.candidates === null ? null : Math.max(0, request.candidates - request.ids.length),
    summary: {
      priced: classes.priced.length,
      unavailable: classes.unavailable.length,
      noPrice: classes.noPrice.length,
      omitted: classes.omitted.length,
      rejected: classes.rejected.length,
    },
    unavailable: classes.unavailable,
    noPrice: classes.noPrice,
    omitted: classes.omitted,
    rejected: classes.rejected,
    unexplained: classes.unexplained,
    routeChecked: sample,
    routeMismatches,
  };
  receipt.exactShare = Number((receipt.summary.priced / receipt.requested).toFixed(4));
  return receipt;
}

/** Receipts for each region plus the deployment they were read from. */
export async function readback(io, { sha, regions = ["gb", "de"], floor = EXACT_FLOOR }) {
  const deployed = async () => {
    const health = await io.get("/v1/health", false);
    if (health.d1Reachable !== true) throw new ReadbackError("health reports D1 unreachable");
    return health.commit;
  };
  const commit = await deployed();
  if (commit !== sha) throw new ReadbackError(`the deployed commit is ${String(commit)}, not ${sha}`);
  const receipts = [];
  for (const region of regions) {
    const receipt = await regionReceipt(io, region);
    const failures = evaluate(receipt, floor);
    receipts.push({ ...receipt, pass: failures.length === 0, failures });
  }
  if ((await deployed()) !== commit) throw new ReadbackError("the deployment changed during the readback");
  return { sha, floor, pass: receipts.every(({ pass }) => pass), regions: receipts };
}

/** Real sources: D1 (SELECT only), R2 and the keyed API, all by GET or read-only query. */
export function liveIo({ apiKey, origin, token, accountId, databaseId, bucket }) {
  const call = async (url, init) => {
    let response;
    try {
      response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(20_000) });
    } catch {
      throw new ReadbackError(`request to ${new URL(url).host} failed`);
    }
    return response;
  };
  const cloudflare = { Authorization: `Bearer ${token}` };
  return {
    async query(sql, params) {
      if (!/^\s*SELECT\b/i.test(sql) || sql.includes(";")) throw new ReadbackError("only a single SELECT may run");
      const response = await call(`${CLOUDFLARE}/accounts/${accountId}/d1/database/${databaseId}/query`, {
        method: "POST",
        headers: { ...cloudflare, "Content-Type": "application/json" },
        body: JSON.stringify({ sql, params }),
      });
      const body = await response.json().catch(() => null);
      const rows = body?.result?.[0]?.results;
      if (!response.ok || body?.success !== true || !Array.isArray(rows)) throw new ReadbackError(`D1 query failed (HTTP ${response.status})`);
      return rows;
    },
    async readRaw(key) {
      const response = await call(`${CLOUDFLARE}/accounts/${accountId}/r2/buckets/${bucket}/objects/${encodeURIComponent(key)}`, { headers: cloudflare });
      if (response.status !== 200) throw new ReadbackError(`archive object ${key} unreadable (HTTP ${response.status})`);
      const text = await response.text();
      if (text.length > MAX_RAW_BYTES) throw new ReadbackError(`archive object ${key} is too large`);
      return text;
    },
    async get(path, keyed = true) {
      const response = await call(origin + path, { headers: keyed ? { Authorization: `Bearer ${apiKey}` } : {} });
      if (response.status !== 200) throw new ReadbackError(`GET ${path.split("?")[0]} answered HTTP ${response.status}`);
      return response.json().catch(() => {
        throw new ReadbackError(`GET ${path.split("?")[0]} did not answer JSON`);
      });
    },
  };
}

export function parseArguments(argv, env) {
  const options = { floor: EXACT_FLOOR, regions: ["gb", "de"], origin: API_ORIGIN, databaseId: DATABASE_ID, bucket: BUCKET };
  const known = new Set(["--sha", "--floor", "--regions", "--origin", "--database-id", "--bucket"]);
  for (let i = 0; i < argv.length; i += 2) {
    if (!known.has(argv[i]) || argv[i + 1] === undefined) throw new ReadbackError(`unknown or incomplete option ${argv[i]}`);
    options[argv[i].slice(2).replace(/-(\w)/g, (_, letter) => letter.toUpperCase())] = argv[i + 1];
  }
  if (!/^[0-9a-f]{40}$/.test(options.sha ?? "")) throw new ReadbackError("--sha must be the 40-character deployed commit");
  options.floor = Number(options.floor);
  if (!(options.floor > 0 && options.floor <= 1)) throw new ReadbackError("--floor must be above 0 and at most 1");
  if (typeof options.regions === "string") options.regions = options.regions.split(",");
  if (options.regions.length === 0 || !options.regions.every((region) => region in MARKETS) || new Set(options.regions).size !== options.regions.length) {
    throw new ReadbackError("--regions must be a list of gb and de");
  }
  if (new URL(options.origin).protocol !== "https:") throw new ReadbackError("--origin must be https");
  if (!/^gda_live_/.test(env.GDA_API_KEY ?? "")) throw new ReadbackError("GDA_API_KEY must be a production gda_live_ key");
  if (!env.CLOUDFLARE_API_TOKEN || !/^[0-9a-f]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID ?? "")) {
    throw new ReadbackError("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required for the read-only D1 and R2 reads");
  }
  return options;
}

async function main() {
  try {
    const options = parseArguments(process.argv.slice(2), process.env);
    const io = liveIo({
      apiKey: process.env.GDA_API_KEY,
      origin: options.origin.replace(/\/$/, ""),
      token: process.env.CLOUDFLARE_API_TOKEN,
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
      databaseId: options.databaseId,
      bucket: options.bucket,
    });
    const result = await readback(io, options);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.pass ? 0 : 1;
  } catch (error) {
    // Exit 1 means a region failed; anything that stops the receipt is 2, with no stack or payload.
    console.error(`readback-eshop-exact: ${error instanceof ReadbackError ? error.message : `unexpected failure (${error?.name ?? "Error"})`}`);
    process.exitCode = 2;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
