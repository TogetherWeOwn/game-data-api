// Read-only change-detect readout: how much conditional GET saves per store and UTC day.
//
//   CF_ACCOUNT_ID=... CF_R2_TOKEN=... node scripts/read-change-detect.mjs \
//     <production|staging> <YYYY-MM-DD> [--min-reads 20] [--sample 200] [--status prices-status.json]
//
// Sources: the write-once daily confirmation records in R2 (`history/<store>/Y/M/D/confirmations/`)
// and the validator objects that `readConditionalGet` keeps (`raw/validators/v1/<store>/`). A
// confirmation holds only the first read of each scope each UTC day. That read follows the 24 hour
// forced full read, so its 304 count under-reports. The authoritative counts are `storeCalls` and
// `notModifiedReads` in the saved JSON of `GET /v1/prices/status?days=N` (`--status`); days from
// before that counter shipped have no `notModifiedReads` and stay unknown. The script reads R2 only.
const API = "https://api.cloudflare.com/client/v4";
const BUCKETS = { production: "game-data-api-production-data", staging: "game-data-api-staging-data" };
const PAGE = 1000;
const CONCURRENCY = 4;
const DEFAULT_MIN_READS = 20;
const DEFAULT_SAMPLE = 200;

class ReadError extends Error {}

const validDay = (day) => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  Number.isFinite(Date.parse(day)) && new Date(Date.parse(day)).toISOString().slice(0, 10) === day;
const count = (value) => Number.isSafeInteger(value) && value >= 0;

async function readJson(request, url, token, retryDelayMs = 2_000) {
  for (let attempt = 1; ; attempt += 1) {
    const last = attempt >= 6;
    let response;
    try {
      response = await request(url, {
        headers: { Authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(30_000),
      });
    } catch {
      if (last) throw new ReadError("R2 request failed");
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
      continue;
    }
    // The Cloudflare API throttles bursts and sometimes answers with a truncated body. Retry a few times.
    if ((response.status === 429 || response.status >= 500) && !last) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
      continue;
    }
    if (!response.ok) throw new ReadError(`R2 HTTP ${response.status}`);
    try {
      return await response.json();
    } catch {
      if (last) throw new ReadError("R2 returned invalid JSON");
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
    }
  }
}

async function listObjects(request, base, token, prefix, delimiter) {
  const objects = [];
  const prefixes = [];
  for (let cursor; ;) {
    const query = new URLSearchParams({ prefix, per_page: String(PAGE) });
    if (delimiter) query.set("delimiter", delimiter);
    if (cursor) query.set("cursor", cursor);
    const page = await readJson(request, `${base}/objects?${query}`, token);
    if (page?.success === false || !Array.isArray(page?.result)) throw new ReadError("R2 list failed");
    objects.push(...page.result);
    prefixes.push(...(page.result_info?.delimited ?? []));
    if (!page.result_info?.is_truncated) return { objects, prefixes };
    cursor = page.result_info.cursor;
    if (!cursor) throw new ReadError("R2 list is truncated without a cursor");
  }
}

async function mapLimited(items, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  }));
  return results;
}

/** Up to `limit` evenly spaced items, so a store with thousands of records costs a bounded number of reads. */
export function evenSample(items, limit) {
  if (items.length <= limit) return items;
  return Array.from({ length: limit }, (_, index) => items[Math.floor((index * items.length) / limit)]);
}

/**
 * One confirmation record holds the first validated read of a product set that day. A record
 * without a numeric `notModifiedReads` predates the field, so its 304 count is unknown, not zero.
 */
export function summarizeConfirmations(records) {
  const total = { confirmations: records.length, known: 0, unknown: 0, notModified: 0, fetchSteps: {}, regions: new Set() };
  for (const record of records) {
    if (count(record?.notModifiedReads)) {
      total.known += 1;
      total.notModified += record.notModifiedReads;
    } else {
      total.unknown += 1;
    }
    const step = typeof record?.fetchStep === "string" ? record.fetchStep : "unknown";
    total.fetchSteps[step] = (total.fetchSteps[step] ?? 0) + 1;
    if (typeof record?.region === "string") total.regions.add(record.region);
  }
  return { ...total, regions: [...total.regions].sort() };
}

/** Validator objects exist only when a cacheable 200 returned ETag or Last-Modified. */
export function summarizeValidators(objects, now = Date.now()) {
  const ages = objects.map((object) => (now - Number(object.custom_metadata?.fetchedAt)) / 3_600_000)
    .filter((age) => Number.isFinite(age) && age >= 0).toSorted((a, b) => a - b);
  const sizes = objects.map((object) => object.size).filter(count).toSorted((a, b) => a - b);
  let etag = 0;
  let modified = 0;
  for (const { custom_metadata: meta } of objects) {
    if (meta?.etag) etag += 1;
    if (meta?.modified) modified += 1;
  }
  return {
    objects: objects.length,
    withEtag: etag,
    withLastModified: modified,
    // A validator survives an hour only when later reads were 304s (or identical 200s), so its age
    // lower-bounds how long reads kept revalidating.
    ageHoursP50: ages.length > 0 ? Number(ages[Math.floor((ages.length - 1) / 2)].toFixed(1)) : null,
    ageHoursP90: ages.length > 0 ? Number(ages[Math.floor((ages.length - 1) * 0.9)].toFixed(1)) : null,
    medianBodyBytes: sizes.length > 0 ? sizes[Math.floor((sizes.length - 1) / 2)] : null,
    totalBodyBytes: sizes.reduce((sum, size) => sum + size, 0),
  };
}

/**
 * `statusRow` is the store's `days[]` entry from /v1/prices/status, or null. Only it can say how many
 * reads there were and how many were 304s; the confirmation sample covers each scope's first read of
 * the day, which follows the 24 hour forced full read.
 */
export function storeRow(day, store, confirmations, validators, statusRow, minReads) {
  const { known, unknown, notModified } = confirmations;
  const storeCalls = count(statusRow?.storeCalls) ? statusRow.storeCalls : null;
  const authoritative = storeCalls !== null && count(statusRow?.notModifiedReads) && statusRow.notModifiedReads <= storeCalls;
  const notModifiedReads = authoritative ? statusRow.notModifiedReads : null;
  const confirmed = confirmations.listed ?? confirmations.confirmations;
  const reads = storeCalls ?? (confirmed > 0 ? confirmed : null);
  let label = "measured";
  const homeLine = confirmations.confirmations > 0 && !confirmations.fetchSteps.direct;
  if (reads === null) label = "no_direct_reads";
  else if (homeLine) label = "home_line_no_conditional_get";
  else if (validators.objects === 0) label = "no_validators_returned";
  else if (!authoritative) label = "304_count_unknown";
  else if (notModifiedReads === 0) label = "zero_304";
  return {
    day, store, label, reads, readsSource: storeCalls === null ? "confirmations" : "status",
    notModifiedReads,
    notModifiedShare: authoritative && storeCalls > 0 ? notModifiedReads / storeCalls : null,
    fullBodyReads: authoritative ? storeCalls - notModifiedReads : null,
    meetsMinReads: reads !== null && reads >= minReads,
    // Estimate: median cached body size of the store's validator objects per avoided body.
    estimatedBytesAvoided: authoritative && validators.medianBodyBytes !== null ? notModifiedReads * validators.medianBodyBytes : null,
    firstReadSample: {
      confirmations: confirmations.confirmations,
      listed: confirmed,
      withKnown304Count: known,
      withUnknown304Count: unknown,
      notModifiedReads: known > 0 ? notModified : null,
      fetchSteps: confirmations.fetchSteps,
      regions: confirmations.regions,
    },
    validators,
  };
}

/**
 * The stores with the most full-body reads and no 304, among stores with enough reads. Without
 * status counts a store ranks on its first-read sample, flagged as such.
 */
export function worstStores(rows, limit = 3) {
  const candidates = rows.filter((row) => row.meetsMinReads && (row.notModifiedReads === 0
    || (row.notModifiedReads === null && row.firstReadSample.withKnown304Count > 0 && row.firstReadSample.notModifiedReads === 0)));
  return candidates
    .map((row) => ({ ...row, rankBasis: row.notModifiedReads === 0 ? "status" : "first_read_sample", rankReads: row.fullBodyReads ?? row.reads }))
    .toSorted((a, b) => b.rankReads - a.rankReads || a.store.localeCompare(b.store))
    .slice(0, limit)
    .map(({ store, label, rankBasis, rankReads }) => ({ store, label, rankBasis, fullBodyReads: rankReads }));
}

function statusRowFor(status, day, store) {
  return status?.days?.find((entry) => entry.day === day && entry.store === store) ?? null;
}

export async function readChangeDetect(args, env, request = fetch, readFile) {
  const [target, day, ...rest] = args;
  let minReads = DEFAULT_MIN_READS;
  let sample = DEFAULT_SAMPLE;
  let statusPath = null;
  for (let index = 0; index < rest.length; index += 2) {
    if (rest[index] === "--min-reads" && /^\d+$/.test(rest[index + 1] ?? "")) minReads = Number(rest[index + 1]);
    else if (rest[index] === "--sample" && /^[1-9]\d*$/.test(rest[index + 1] ?? "")) sample = Number(rest[index + 1]);
    else if (rest[index] === "--status" && rest[index + 1]) statusPath = rest[index + 1];
    else throw new ReadError("Unknown option");
  }
  if (!Object.hasOwn(BUCKETS, target) || !validDay(day)) {
    throw new ReadError("Usage: read-change-detect.mjs <production|staging> <YYYY-MM-DD> [--min-reads N] [--sample N] [--status file]");
  }
  const { CF_ACCOUNT_ID: account, CF_R2_TOKEN: token } = env;
  if (!/^[a-f0-9]{32}$/.test(account ?? "") || !token) throw new ReadError("Set CF_ACCOUNT_ID and CF_R2_TOKEN (read-only R2)");
  const status = statusPath ? JSON.parse(await readFile(statusPath, "utf8")) : null;
  const base = `${API}/accounts/${account}/r2/buckets/${BUCKETS[target]}`;
  const { prefixes } = await listObjects(request, base, token, "history/", "/");
  const stores = prefixes.map((prefix) => prefix.slice("history/".length, -1)).filter((store) => store && !store.startsWith("_"));
  const dayPath = day.replaceAll("-", "/");
  const rows = [];
  for (const store of stores) {
    console.error(`reading ${store}`);
    const { objects } = await listObjects(request, base, token, `history/${store}/${dayPath}/confirmations/`);
    const records = await mapLimited(evenSample(objects, sample), async ({ key }) => {
      const url = `${base}/objects/${key.split("/").map(encodeURIComponent).join("/")}`;
      return readJson(request, url, token);
    });
    const validators = await listObjects(request, base, token, `raw/validators/v1/${store}/`);
    rows.push(storeRow(
      day, store, { ...summarizeConfirmations(records), listed: objects.length }, summarizeValidators(validators.objects),
      statusRowFor(status, day, store), minReads,
    ));
  }
  return { day, target, minReads, readsNote: status ? "reads and 304s from status" : "no status file: reads are first-read confirmations and the 304 count is unknown", stores: rows, worstThree: worstStores(rows) };
}

if (import.meta.main) {
  try {
    const { readFile } = await import("node:fs/promises");
    console.log(JSON.stringify(await readChangeDetect(process.argv.slice(2), process.env, fetch, readFile), null, 2));
  } catch (error) {
    console.error(error instanceof ReadError || error instanceof SyntaxError ? error.message : "Unable to read change-detect measurements");
    process.exitCode = 1;
  }
}
