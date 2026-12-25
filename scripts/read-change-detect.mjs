import { gunzipSync } from "node:zlib";

const API = "https://api.cloudflare.com/client/v4";
const BUCKETS = {
  production: "game-data-api-production-data",
  staging: "game-data-api-staging-data",
};
/**
 * The first UTC day each environment counted 304s from start to end. Migration 0049 gave every older row
 * a 0, so earlier days are unknown. Deploy run 47561716079 applied it and verified the counting Worker on
 * both on 2026-12-05 (staging 19:57, production 20:03 UTC). Every deployment up to 2026-12-19 contains it.
 */
const FIRST_304_DAY = { production: "2026-12-06", staging: "2026-12-06" };
const PAGE = 1000;
const CONCURRENCY = 4;
const DEFAULT_MIN_READS = 20;
const DEFAULT_SAMPLE = 200;

class ReadError extends Error {}

const validDay = (day) =>
  typeof day === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  Number.isFinite(Date.parse(day)) &&
  new Date(Date.parse(day)).toISOString().slice(0, 10) === day;
const count = (value) => Number.isSafeInteger(value) && value >= 0;

/** Newer archive objects are gzip, older ones plain. `fetch` has decoded the gzip if the API named the encoding. */
async function parseBody(response) {
  const body = Buffer.from(await response.arrayBuffer());
  const packed = body[0] === 0x1f && body[1] === 0x8b;
  return JSON.parse((packed ? gunzipSync(body) : body).toString());
}

async function readJson(request, url, token, retryDelayMs = 2_000) {
  for (let attempt = 1; ; attempt += 1) {
    const last = attempt >= 6;
    let response;
    try {
      response = await request(url, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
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
      return await parseBody(response);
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
    if (page?.success === false || !Array.isArray(page?.result))
      throw new ReadError("R2 list failed");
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
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index]);
      }
    }),
  );
  return results;
}

export function evenSample(items, limit) {
  if (items.length <= limit) return items;
  return Array.from(
    { length: limit },
    (_, index) => items[Math.floor((index * items.length) / limit)],
  );
}

export function summarizeConfirmations(records) {
  const total = {
    confirmations: records.length,
    known: 0,
    unknown: 0,
    notModified: 0,
    fetchSteps: {},
    regions: new Set(),
  };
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

export function summarizeValidators(objects, now = Date.now()) {
  const ages = objects
    .map((object) => (now - Number(object.custom_metadata?.fetchedAt)) / 3_600_000)
    .filter((age) => Number.isFinite(age) && age >= 0)
    .toSorted((a, b) => a - b);
  const sizes = objects
    .map((object) => object.size)
    .filter(count)
    .toSorted((a, b) => a - b);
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
    ageHoursP50:
      ages.length > 0 ? Number(ages[Math.floor((ages.length - 1) / 2)].toFixed(1)) : null,
    ageHoursP90:
      ages.length > 0 ? Number(ages[Math.floor((ages.length - 1) * 0.9)].toFixed(1)) : null,
    medianBodyBytes: sizes.length > 0 ? sizes[Math.floor((sizes.length - 1) / 2)] : null,
    totalBodyBytes: sizes.reduce((sum, size) => sum + size, 0),
  };
}

/**
 * What is known about the day's counters. A failed counter write loses reads and 304s together.
 * - A gap of 0 means the archived price changes were compared and all counted.
 * - A null gap also means "never compared", so it needs the archive's own change count.
 * - A file without the field was not compared.
 * A confirmation's reads are always counted too, so confirmations that show more are also a loss.
 * No state proves that every attempt was counted: one that fails before its counter write and changes
 * no price leaves nothing in D1 or R2.
 */
function counterState(statusRow, listed, sampleNotModified, archivedChanges) {
  if (!count(statusRow?.storeCalls)) return "missing";
  const { storeCalls, notModifiedReads, changes, uncountedChanges: gap } = statusRow;
  if (
    (gap !== undefined && gap !== null && gap !== 0) ||
    listed > storeCalls ||
    (count(notModifiedReads) && sampleNotModified > notModifiedReads)
  )
    return "incomplete";
  if (gap === 0) return "reconciled";
  if (gap === undefined) return "gap_not_reported";
  if (archivedChanges === null || !count(changes)) return "not_compared";
  return archivedChanges > changes ? "incomplete" : "no_gap_recorded";
}

const UNVERIFIED = new Set(["gap_not_reported", "not_compared"]);
/** Exact figures need a record of every attempt, which nothing stored gives. The keys stay for readers. */
const WITHHELD = {
  reads: null,
  notModifiedReads: null,
  notModifiedShare: null,
  fullBodyReads: null,
  estimatedBytesAvoided: null,
};

export function storeRow(
  day,
  store,
  confirmations,
  validators,
  statusRow,
  minReads,
  archivedChanges = null,
  first304Day = null,
) {
  const { known, unknown } = confirmations;
  const sampleNotModified = known > 0 ? confirmations.notModified : null;
  const listed = confirmations.listed ?? confirmations.confirmations;
  const counted304s = first304Day !== null && day >= first304Day;
  const counters = counterState(
    statusRow,
    listed,
    counted304s ? sampleNotModified : null,
    archivedChanges,
  );
  const storeCalls = counters === "missing" ? null : statusRow.storeCalls;
  const counted =
    storeCalls !== null &&
    count(statusRow.notModifiedReads) &&
    statusRow.notModifiedReads <= storeCalls &&
    (counted304s || statusRow.notModifiedReads > 0)
      ? statusRow.notModifiedReads
      : null;
  const atLeast = {
    reads: Math.max(storeCalls ?? 0, listed),
    notModifiedReads:
      counted === null && sampleNotModified === null
        ? null
        : Math.max(counted ?? 0, sampleNotModified ?? 0),
  };
  let label = "304_count_unknown";
  const seen304 = atLeast.notModifiedReads > 0;
  const homeLine = listed > 0 && confirmations.fetchSteps.home_proxy === listed;
  // What is wrong with the counters comes first, so no other fact about the store can hide it.
  if (counters === "incomplete") label = "counters_incomplete";
  else if (UNVERIFIED.has(counters)) label = "counters_unverified";
  else if (atLeast.reads === 0) label = "no_reads_recorded";
  else if (homeLine && !seen304) label = "home_line_no_conditional_get";
  else if (validators.objects === 0 && !seen304) label = "no_validators_returned";
  return {
    day,
    store,
    label,
    counters,
    failures: count(statusRow?.failures) ? statusRow.failures : null,
    readsSource: storeCalls === null ? "confirmations" : "status",
    ...WITHHELD,
    atLeast,
    meetsMinReads: atLeast.reads >= minReads ? true : null,
    firstReadSample: {
      confirmations: confirmations.confirmations,
      listed,
      withKnown304Count: known,
      withUnknown304Count: unknown,
      notModifiedReads: sampleNotModified,
      fetchSteps: confirmations.fetchSteps,
      regions: confirmations.regions,
    },
    validators,
  };
}

/** Stores with no 304 on record. Any of them may have had one, so the list is not a ranking. */
export function unrankedStores(rows) {
  return rows
    .filter((row) => !(row.atLeast.notModifiedReads > 0))
    .map(({ store, label, counters, meetsMinReads, atLeast }) => ({
      store,
      label,
      counters,
      meetsMinReads,
      atLeast,
    }));
}

function statusRowFor(status, day, store) {
  return status?.days?.find((entry) => entry.day === day && entry.store === store) ?? null;
}

/** The newest store success in the file. The file was saved at or after it, whatever its own date. */
const savedAfter = (status) =>
  Math.max(
    ...(status?.freshness ?? [])
      .map(({ newestSuccess }) => Date.parse(newestSuccess))
      .filter(Number.isFinite),
  );

/** The price changes the archive stored that day, or null unless the status file is newer than it. */
async function readArchivedChanges(request, base, token, key, status) {
  const { objects } = await listObjects(request, base, token, key);
  if (!(Date.parse(objects[0]?.last_modified) < savedAfter(status))) return null;
  const { rows } = await readJson(request, `${base}/objects/${key}`, token);
  return count(rows) ? rows : null;
}

export async function readChangeDetect(args, env, request = fetch, readFile) {
  const [target, day, ...rest] = args;
  let minReads = DEFAULT_MIN_READS;
  let sample = DEFAULT_SAMPLE;
  let statusPath = null;
  for (let index = 0; index < rest.length; index += 2) {
    if (rest[index] === "--min-reads" && /^\d+$/.test(rest[index + 1] ?? ""))
      minReads = Number(rest[index + 1]);
    else if (rest[index] === "--sample" && /^[1-9]\d*$/.test(rest[index + 1] ?? ""))
      sample = Number(rest[index + 1]);
    else if (rest[index] === "--status" && rest[index + 1]) statusPath = rest[index + 1];
    else throw new ReadError("Unknown option");
  }
  if (!Object.hasOwn(BUCKETS, target) || !validDay(day)) {
    throw new ReadError(
      "Usage: read-change-detect.mjs <production|staging> <YYYY-MM-DD> [--min-reads N] [--sample N] [--status file]",
    );
  }
  const { CF_ACCOUNT_ID: account, CF_R2_TOKEN: token } = env;
  if (!/^[a-f0-9]{32}$/.test(account ?? "") || !token)
    throw new ReadError("Set CF_ACCOUNT_ID and CF_R2_TOKEN (read-only R2)");
  const status = statusPath ? JSON.parse(await readFile(statusPath, "utf8")) : null;
  const base = `${API}/accounts/${account}/r2/buckets/${BUCKETS[target]}`;
  const { prefixes } = await listObjects(request, base, token, "history/", "/");
  const stores = prefixes
    .map((prefix) => prefix.slice("history/".length, -1))
    .filter((store) => store && !store.startsWith("_"));
  const statusOnly = (status?.days ?? [])
    .filter((entry) => entry.day === day && !stores.includes(entry.store))
    .map((entry) => entry.store);
  const unlisted = status === null ? "unknown, no status file" : statusOnly.join(", ") || "none";
  const dayPath = day.replaceAll("-", "/");
  const rows = [];
  for (const store of stores) {
    console.error(`reading ${store}`);
    const { objects } = await listObjects(
      request,
      base,
      token,
      `history/${store}/${dayPath}/confirmations/`,
    );
    const records = await mapLimited(evenSample(objects, sample), async ({ key }) => {
      const url = `${base}/objects/${key.split("/").map(encodeURIComponent).join("/")}`;
      return readJson(request, url, token);
    });
    const validators = await listObjects(request, base, token, `raw/validators/v1/${store}/`);
    const statusRow = statusRowFor(status, day, store);
    const archivedChanges =
      statusRow?.uncountedChanges === null
        ? await readArchivedChanges(
            request,
            base,
            token,
            `history/${store}/${dayPath}/_complete.json`,
            status,
          )
        : null;
    rows.push(
      storeRow(
        day,
        store,
        { ...summarizeConfirmations(records), listed: objects.length },
        summarizeValidators(validators.objects),
        statusRow,
        minReads,
        archivedChanges,
        FIRST_304_DAY[target],
      ),
    );
  }
  return {
    day,
    target,
    first304Day: FIRST_304_DAY[target],
    minReads,
    readsNote: rows.some((row) => row.readsSource === "status")
      ? "reads and 304s from status, as lower bounds in atLeast: an attempt can fail without a trace, so no total, share or ranking is given"
      : "no status counters for this day: atLeast.reads counts first-read confirmations, the 304 count is unknown and no store can be ranked",
    storesNote: `only stores with history in R2 are listed, here and in notRanked. Stores with a status row for this day that are not listed: ${unlisted}`,
    stores: rows,
    worstThree: [],
    notRanked: unrankedStores(rows),
  };
}

if (import.meta.main) {
  try {
    const { readFile } = await import("node:fs/promises");
    console.log(
      JSON.stringify(
        await readChangeDetect(process.argv.slice(2), process.env, fetch, readFile),
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(
      error instanceof ReadError || error instanceof SyntaxError
        ? error.message
        : "Unable to read change-detect measurements",
    );
    process.exitCode = 1;
  }
}
