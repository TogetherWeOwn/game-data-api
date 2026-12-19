const API = "https://api.cloudflare.com/client/v4";
const BUCKETS = {
  production: "game-data-api-production-data",
  staging: "game-data-api-staging-data",
};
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
 * What the day's counters can prove. A failed counter write loses reads and 304s together, so the
 * counters are only lower bounds until the archived price changes were compared with them.
 * - A gap of 0 is that comparison.
 * - A null gap also means "never compared", so it needs the archive's own change count.
 * - A file without the field proves nothing.
 * A confirmation's reads are always counted too, so confirmations that show more are also a loss.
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

const COMPLETE = new Set(["reconciled", "no_gap_recorded"]);
const UNVERIFIED = new Set(["gap_not_reported", "not_compared"]);

export function storeRow(
  day,
  store,
  confirmations,
  validators,
  statusRow,
  minReads,
  archivedChanges = null,
) {
  const { known, unknown } = confirmations;
  const sampleNotModified = known > 0 ? confirmations.notModified : null;
  const listed = confirmations.listed ?? confirmations.confirmations;
  const counters = counterState(statusRow, listed, sampleNotModified, archivedChanges);
  const complete = COMPLETE.has(counters);
  const storeCalls = counters === "missing" ? null : statusRow.storeCalls;
  const counted =
    storeCalls !== null &&
    count(statusRow.notModifiedReads) &&
    statusRow.notModifiedReads <= storeCalls
      ? statusRow.notModifiedReads
      : null;
  const reads = complete ? storeCalls : null;
  const notModifiedReads = complete ? counted : null;
  const measured = notModifiedReads !== null;
  const knownReads = Math.max(storeCalls ?? 0, listed);
  const atLeast = measured
    ? null
    : {
        reads: knownReads,
        notModifiedReads:
          counted === null && sampleNotModified === null
            ? null
            : Math.max(counted ?? 0, sampleNotModified ?? 0),
      };
  let label = "measured";
  const seen304 = (notModifiedReads ?? atLeast?.notModifiedReads ?? 0) > 0;
  const homeLine = listed > 0 && confirmations.fetchSteps.home_proxy === listed;
  if (knownReads === 0 && (complete || counters === "missing")) label = "no_direct_reads";
  else if (homeLine && !seen304) label = "home_line_no_conditional_get";
  else if (validators.objects === 0 && !seen304) label = "no_validators_returned";
  else if (counters === "incomplete") label = "counters_incomplete";
  else if (UNVERIFIED.has(counters)) label = "counters_unverified";
  else if (!measured) label = "304_count_unknown";
  else if (notModifiedReads === 0) label = "zero_304";
  return {
    day,
    store,
    label,
    counters,
    reads,
    readsSource: storeCalls === null ? "confirmations" : "status",
    notModifiedReads,
    notModifiedShare: measured && reads > 0 ? notModifiedReads / reads : null,
    fullBodyReads: measured ? reads - notModifiedReads : null,
    atLeast,
    meetsMinReads: knownReads >= minReads ? true : complete ? false : null,
    estimatedBytesAvoided:
      measured && validators.medianBodyBytes !== null
        ? notModifiedReads * validators.medianBodyBytes
        : null,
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

/**
 * Only complete counters can show that a store got no 304. Confirmations cannot, even when all were
 * read: they miss later reads of a scope, product pages and failed confirmation writes. An empty
 * validator listing describes the bucket now, not that day.
 */
export function worstStores(rows, limit = 3) {
  return rows
    .filter((row) => row.meetsMinReads && row.notModifiedReads === 0)
    .map(({ store, label, counters, fullBodyReads }) => ({ store, label, counters, fullBodyReads }))
    .toSorted((a, b) => b.fullBodyReads - a.fullBodyReads || a.store.localeCompare(b.store))
    .slice(0, limit);
}

/** Stores that could belong among the worst, but whose counts cannot show it. */
export function unrankedStores(rows) {
  return rows
    .filter(
      (row) =>
        row.label !== "no_direct_reads" &&
        row.meetsMinReads !== false &&
        row.notModifiedReads === null &&
        !(row.atLeast?.notModifiedReads > 0),
    )
    .map(({ store, label, counters, atLeast }) => ({ store, label, counters, atLeast }));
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
      ),
    );
  }
  return {
    day,
    target,
    minReads,
    readsNote: rows.some((row) => row.readsSource === "status")
      ? "reads and 304s from status; atLeast holds lower bounds where the counters are not proven complete"
      : "no status counters for this day: atLeast.reads counts first-read confirmations, the 304 count is unknown and no store can be ranked",
    stores: rows,
    worstThree: worstStores(rows),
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
