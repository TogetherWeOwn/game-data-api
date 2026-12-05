import { notifyPriceDrop, priceDropAt } from "../alerts/outbox";
import type { WorkerEnv } from "../env";
import { archiveConfirmation } from "./archive";
import { challengeSignal, isBlockStatus, isLoginUrl } from "./block-signals";
import { readConditionalGet, type Validators } from "./conditional";
import { bucketCheckKey, sha256Hex, stateKey, utcDay } from "./engine";
import { getStoreHealth, isBackingOff, recordBlock, recordRecovery } from "./health";
import { isSteamOpeningRefresh, STEAM_OPENING_BUCKET, steamCheckKeys } from "./heat";
import { FetchFailure, MissingRelayBody, type BatchAdapter, type FetchStep, type Offer, type PriceRefreshMessage, type StoreAdapter } from "./types";

export type Fetcher = (url: string, conditional?: Validators) => Promise<Response>;

const FETCH_TIMEOUT_MS = 20_000;
/** Below this share of parseable entries a batch is treated as a block, not as price data. */
const MIN_PARSE_RATE = 0.8;
const USER_AGENT = "Mozilla/5.0 (compatible; GameDataAPI/0.1; price refresh)";

/** Largest store body read. Steam's 100-app batch is about 15 KB and a search page about 200 KB. */
/** Humble's rendered store front is ~3.4 MB (2026-12-03); room for it to grow. */
export const MAX_BODY_BYTES = 8 * 1024 * 1024;
/**
 * Batch reads keep every body of a bucket until it is parsed and archived, and each read is
 * parsed whole, so they get much tighter caps than single reads: one read and the sum of a
 * bucket's reads (in UTF-16 units, what the isolate holds) stay far under the 128 MB isolate.
 * A Steam 100-id read is ~15 KB and an Xbox one ~0.5 MB; an Xbox bucket averages ~1.6 MB.
 */
export const MAX_BATCH_READ_BYTES = 2 * 1024 * 1024;
export const MAX_BUCKET_BYTES = 8 * 1024 * 1024;

/** Raw C0 controls never occur in valid JSON and would expand 6x when re-serialized (form feed, 2x, is tolerated). */
const JSON_FORBIDDEN_CONTROL = /[\u0000-\u0008\u000B\u000E-\u001F]/;
/** Store JSON nests a handful of levels; deeper nesting is refused before JSON.parse builds it. */
export const MAX_JSON_DEPTH = 64;

/** Whether `text`'s arrays and objects nest deeper than `max`, ignoring brackets inside strings. */
export function nestsDeeperThan(text: string, max: number): boolean {
  let depth = 0;
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (inString) {
      if (code === 0x5c) index += 1; // backslash: skip the escaped character
      else if (code === 0x22) inString = false;
    } else if (code === 0x22) {
      inString = true;
    } else if (code === 0x7b || code === 0x5b) {
      depth += 1;
      if (depth > max) return true;
    } else if (code === 0x7d || code === 0x5d) {
      depth -= 1;
    }
  }
  return false;
}

export const defaultFetcher: Fetcher = (url, conditional) =>
  fetch(url, {
    headers: { Accept: "application/json", "User-Agent": USER_AGENT, ...conditional },
    // A redirect never takes a read off the store's origin; it is classified below.
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

/** Reads a body up to `limit` bytes, failing as soon as it is exceeded instead of buffering it. */
export async function readBounded(response: Response, limit: number): Promise<string> {
  const declared = Number(response.headers.get("Content-Length") ?? "0");
  if (declared > limit) {
    await response.body?.cancel();
    throw new FetchFailure("body_too_large", false);
  }
  if (response.body === null) {
    return "";
  }
  const reader = response.body.getReader();
  // Chunks are copied into one growing buffer as they arrive: keeping each chunk object would let a
  // body sent in tiny chunks cost far more memory than its byte count.
  let bytes = new Uint8Array(Math.min(limit, 64 * 1024));
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (total + value.byteLength > limit) {
      await reader.cancel();
      throw new FetchFailure("body_too_large", false);
    }
    if (total + value.byteLength > bytes.byteLength) {
      const grown = new Uint8Array(Math.min(limit, Math.max(bytes.byteLength * 2, total + value.byteLength)));
      grown.set(bytes.subarray(0, total));
      bytes = grown;
    }
    bytes.set(value, total);
    total += value.byteLength;
  }
  return new TextDecoder().decode(bytes.subarray(0, total));
}

/** Classifies network errors consistently for batch, listing and collector reads. */
export async function fetchStoreResponse(get: () => Promise<Response>): Promise<Response> {
  try {
    return await get();
  } catch (error) {
    if (error instanceof MissingRelayBody) {
      throw error;
    }
    // A store that times out or drops connections is treated like a block: the whole store backs
    // off instead of every queued bucket retrying into it.
    throw new FetchFailure(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network", true);
  }
}

export async function fetchStoreBody(fetcher: Fetcher, url: string, limit: number = MAX_BODY_BYTES): Promise<string> {
  return readStoreJson(await fetchStoreResponse(() => fetcher(url)), limit, url);
}

/** A block or invalid JSON backs off the store; other 4xx and oversized bodies fail only this read. */
export async function readStoreJson(response: Response, limit: number, url: string): Promise<string> {
  if (response.status !== 200) {
    await response.body?.cancel();
    const redirect = response.status >= 300 && response.status < 400;
    const blocked = isBlockStatus(response.status) || response.status >= 500 || redirect;
    const signal = redirect && isLoginUrl(response.headers.get("Location"), url) ? "login_redirect" : `http_${response.status}`;
    throw new FetchFailure(signal, blocked);
  }
  let body: string;
  try {
    body = await readBounded(response, limit);
  } catch (error) {
    throw error instanceof FetchFailure ? error : new FetchFailure("body_read_error", true);
  }
  const challenge = challengeSignal(response.headers, body);
  if (challenge !== null) throw new FetchFailure(challenge, true);
  if (!body.trimStart().startsWith("{") || JSON_FORBIDDEN_CONTROL.test(body) || nestsDeeperThan(body, MAX_JSON_DEPTH)) {
    // A challenge or login page instead of the store's JSON.
    throw new FetchFailure("non_json_body", true);
  }
  return body;
}

export interface RefreshOutcome {
  result: "skipped_backoff" | "unchanged" | "written" | "blocked";
  storeCalls: number;
  productsChecked: number;
  changes: number;
  rejected: number;
  priceRowsWritten: number;
}


function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
}

/**
 * Aborts the transaction it runs in unless the store's ship gate is open: json() of a non-JSON
 * value raises an error, and it is evaluated only for the row the WHERE clause keeps.
 */
/** A gated write found the store's ship gate closed inside its transaction: nothing was committed. */
export class CanaryGateClosed extends Error {
  constructor(store: string) {
    super(`canary_gate_closed: ${store} committed nothing`);
    this.name = "CanaryGateClosed";
  }
}

const GATE_OPEN_SQL = `SELECT json('canary_gate_closed:' || c.store) FROM (SELECT ?1 AS store) AS c
  WHERE NOT EXISTS (SELECT 1 FROM store_canary WHERE store = c.store AND enabled_at IS NOT NULL)`;

// A page's offers share their observation and provenance. Resolve each offer against the current
// row inside the transaction, so an older observation or a concurrent sale extension is preserved.
// Reject a superseded group before reading its offers. Probe the overlapping keys once per group
// and check individual confirmations only if any of those keys has a newer successful read.
const SNAPSHOT_SQL = `WITH incoming AS (
  SELECT value->>'productId' AS product_id, value->>'status' AS status, value->>'currency' AS currency,
    value->>'initialMinor' AS initial_minor, value->>'finalMinor' AS final_minor,
    value->>'discountPercent' AS discount_percent, CAST(value->>'saleEndsAt' AS INTEGER) AS sale_end,
    value->>'stateKey' AS base_key, value->>'keepSaleEnd' AS keep_sale_end,
    value->>'memberProgram' AS member_program, value->>'memberMinor' AS member_minor,
    value->>'memberEnds' AS member_ends, value->>'keepMember' AS keep_member,
    value->'otherCheckKeys' AS other_check_keys
  FROM json_each(CASE WHEN EXISTS (
    SELECT 1 FROM price_check WHERE store = ?2 AND region = ?3 AND check_key = ?9 AND last_success_at >= ?4
  ) THEN '[]' ELSE ?1 END)
), eligible AS (
  SELECT i.*, c.state_key AS previous_key, c.sale_ends_at AS previous_sale_end,
    c.member_program AS previous_member_program, c.member_price_minor AS previous_member_minor,
    c.member_price_ends_at AS previous_member_ends,
    i.keep_sale_end AND c.status = 'priced' AND c.currency = i.currency
      AND c.initial_minor = i.initial_minor AND c.final_minor = i.final_minor
      AND c.discount_percent = i.discount_percent AND c.final_minor < c.initial_minor
      AND c.sale_ends_at IS NOT NULL AND (c.sale_ends_at > ?4 OR ?13) AS inherit_sale_end,
    i.keep_member AND c.status = 'priced' AND c.currency = i.currency AND c.member_program IS NOT NULL
      AND (c.member_price_ends_at IS NULL OR c.member_price_ends_at > ?4)
      AND c.member_price_minor < i.final_minor AS inherit_member
  FROM incoming i LEFT JOIN price_current c ON c.store = ?2 AND c.region = ?3 AND c.product_id = i.product_id
  WHERE c.changed_at IS NULL OR c.changed_at < ?4
), resolved AS (
  SELECT product_id, status, currency, initial_minor, final_minor, discount_percent, base_key, previous_key,
    other_check_keys,
    CASE WHEN inherit_sale_end THEN previous_sale_end ELSE sale_end END AS sale_ends_at,
    CASE WHEN inherit_member THEN previous_member_program ELSE member_program END AS member_program,
    CASE WHEN inherit_member THEN previous_member_minor ELSE member_minor END AS member_price_minor,
    CASE WHEN inherit_member THEN previous_member_ends ELSE member_ends END AS member_price_ends_at
  FROM eligible
), keyed AS (
  SELECT *, base_key || COALESCE(sale_ends_at, '') || CASE WHEN member_program IS NULL THEN '' ELSE
    '|member:' || member_program || ':' || member_price_minor || ':' || COALESCE(member_price_ends_at, '') END AS state_key
  FROM resolved
), changed AS (
  SELECT * FROM keyed i
  WHERE CASE WHEN previous_key IS state_key THEN false ELSE
    (i.other_check_keys IS NULL OR NOT EXISTS (
      SELECT 1 FROM json_each(?11) AS key
      CROSS JOIN price_check AS checks
      WHERE checks.store = ?2 AND checks.region = ?3 AND checks.check_key = key.value
        AND checks.last_success_at >= ?4
    ) OR NOT EXISTS (
      SELECT 1 FROM json_each(i.other_check_keys) AS key
      CROSS JOIN price_check AS checks
      WHERE checks.store = ?2 AND checks.region = ?3 AND checks.check_key = key.value
        AND checks.last_success_at >= ?4
        AND json_extract(checks.confirmed, '$."' || i.product_id || '"') >= ?4
    ))
    AND (?10 IS NULL OR NOT EXISTS (
      SELECT 1 FROM listing_signal WHERE store = ?2 AND region = ?3 AND product_id = i.product_id
        AND (read_at > ?10 OR (
          ?12 IS NOT NULL AND signal_key GLOB 'uuid:*' AND signal_key NOT GLOB ('uuid:' || ?12 || '|*')
        ))
    )) END
)
INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
  final_minor, discount_percent, sale_ends_at, state_key, source_route, fetch_step, api_sellable, source_ref,
  member_program, member_price_minor, member_price_ends_at)
SELECT ?2, product_id, ?3, ?4, status, currency, initial_minor, final_minor, discount_percent, sale_ends_at,
  state_key, ?5, ?6, ?7, ?8, member_program, member_price_minor, member_price_ends_at
FROM changed
RETURNING product_id`;

// The all-time low restarts when the currency changes; its `since` is the start of the latest
// period at that final price (a discount-only change at the same final price is not a new period).
const NEW_PRICED = "excluded.status = 'priced'";
const LOW_RESET = "(price_current.low_currency IS NULL OR price_current.low_currency != excluded.currency)";
const SAME_FINAL_BEFORE = `(price_current.status = 'priced' AND price_current.currency = excluded.currency
  AND price_current.final_minor = excluded.final_minor)`;

// Use the just-inserted snapshots to update current prices. This reuses the resolved fields
// and ordering checks above and avoids making D1 process unchanged offers a second time.
const CURRENT_SQL = `INSERT INTO price_current (store, product_id, region, changed_at, status, currency, initial_minor,
  final_minor, discount_percent, sale_ends_at, state_key, source_route, fetch_step, api_sellable, source_ref,
  first_seen_at, low_currency, low_minor, low_since, member_program, member_price_minor, member_price_ends_at)
SELECT s.store, s.product_id, s.region, s.observed_at, s.status, s.currency, s.initial_minor, s.final_minor,
  s.discount_percent, s.sale_ends_at, s.state_key, s.source_route, s.fetch_step, s.api_sellable, s.source_ref,
  s.observed_at, CASE WHEN s.status = 'priced' THEN s.currency END, CASE WHEN s.status = 'priced' THEN s.final_minor END,
  CASE WHEN s.status = 'priced' THEN s.observed_at END, s.member_program, s.member_price_minor, s.member_price_ends_at
FROM json_each(?1) AS ids
CROSS JOIN game_price_snapshot s ON s.store = ?2 AND s.region = ?3 AND s.product_id = ids.value AND s.observed_at = ?4
WHERE s.source_ref = ?5
ON CONFLICT (store, product_id, region) DO UPDATE SET
  changed_at = excluded.changed_at, status = excluded.status, currency = excluded.currency,
  initial_minor = excluded.initial_minor, final_minor = excluded.final_minor,
  discount_percent = excluded.discount_percent, sale_ends_at = excluded.sale_ends_at,
  state_key = excluded.state_key, source_route = excluded.source_route, fetch_step = excluded.fetch_step,
  api_sellable = excluded.api_sellable, source_ref = excluded.source_ref,
  member_program = excluded.member_program, member_price_minor = excluded.member_price_minor,
  member_price_ends_at = excluded.member_price_ends_at,
  low_currency = CASE WHEN ${NEW_PRICED} AND (${LOW_RESET} OR excluded.final_minor < price_current.low_minor)
    THEN excluded.currency ELSE price_current.low_currency END,
  low_minor = CASE WHEN ${NEW_PRICED} AND (${LOW_RESET} OR excluded.final_minor < price_current.low_minor)
    THEN excluded.final_minor ELSE price_current.low_minor END,
  low_since = CASE WHEN ${NEW_PRICED} AND (${LOW_RESET} OR excluded.final_minor < price_current.low_minor
      OR (excluded.final_minor = price_current.low_minor AND NOT ${SAME_FINAL_BEFORE}))
    THEN excluded.changed_at ELSE price_current.low_since END
WHERE price_current.state_key != excluded.state_key AND price_current.changed_at < excluded.changed_at`;

// The confirmation map is merged at commit time against the committed row: products this read
// validated (?6) get its time; products it covered but rejected (?7) keep whatever confirmation is
// committed at that moment, even one a concurrent read wrote; products outside both drop out.
const MERGE_REJECTED_CONFIRMATIONS = `(confirmed, confirmed_count) = (
    SELECT json_group_object(id, at), COUNT(*) FROM (
      SELECT id, CAST(?4 AS INTEGER) AS at FROM fresh
      UNION ALL
      SELECT rejected.value, json_extract(price_check.confirmed, '$."' || rejected.value || '"')
      FROM json_each(?7) AS rejected
      WHERE json_extract(price_check.confirmed, '$."' || rejected.value || '"') IS NOT NULL
    )
  )`;

const checkSuccessSql = (hasRejections: boolean, matchSignals: boolean) => `
WITH fresh(id) AS (
  SELECT value FROM json_each(?6) AS candidate
  ${matchSignals ? `WHERE EXISTS (
    SELECT 1 FROM listing_signal AS signal WHERE signal.store = ?1 AND signal.region = ?2
      AND signal.product_id = candidate.value AND signal.read_at >= signal.signal_since
      AND signal.signal_key = (?8 ->> candidate.value)
  )` : ""}
)
INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, body_hash, confirmed,
  confirmed_count, last_error)
VALUES (?1, ?2, ?3, ?4, ?4, ?5, (SELECT json_group_object(id, CAST(?4 AS INTEGER)) FROM fresh),
  ${matchSignals ? "(SELECT COUNT(*) FROM fresh)" : "json_array_length(?6)"}, NULL)
ON CONFLICT (store, region, check_key) DO UPDATE SET
  checked_at = MAX(price_check.checked_at, ?4), last_success_at = ?4, body_hash = ?5,
  ${hasRejections ? MERGE_REJECTED_CONFIRMATIONS : "confirmed = excluded.confirmed, confirmed_count = excluded.confirmed_count"},
  last_error = CASE WHEN price_check.checked_at > ?4 THEN price_check.last_error ELSE NULL END
WHERE price_check.last_success_at IS NULL OR price_check.last_success_at < ?4
${matchSignals ? "RETURNING confirmed" : ""}`;

const CHECK_FAILURE_SQL = `
INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, body_hash, last_error)
VALUES (?1, ?2, ?3, ?4, NULL, NULL, ?5)
ON CONFLICT (store, region, check_key) DO UPDATE SET
  checked_at = ?4, last_error = ?5
WHERE ?4 > price_check.checked_at OR (?4 = price_check.checked_at AND ?5 IS NOT price_check.last_error)`;

export interface DayCounters {
  storeCalls: number;
  productsChecked: number;
  unchangedBodies: number;
  changes: number;
  rejected: number;
  failures: number;
  priceRowsWritten: number;
  checkRowsWritten: number;
  bookkeepingBatches: number;
  /** Upstream 304 responses used by this refresh. Absent means none. */
  notModifiedReads?: number;
}

function refreshDayStatement(
  db: D1Database,
  day: string,
  store: string,
  region: string,
  counters: DayCounters,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO price_refresh_day (day, store, region, store_calls, products_checked, unchanged_bodies,
         changes, rejected, failures, price_rows_written, bookkeeping_batches, check_rows_written, counter_rows_saved,
         not_modified_reads)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?11 - 1, ?13)
       ON CONFLICT (day, store, region) DO UPDATE SET
         store_calls = store_calls + ?4, products_checked = products_checked + ?5,
         unchanged_bodies = unchanged_bodies + ?6, changes = changes + ?7, rejected = rejected + ?8,
         failures = failures + ?9, price_rows_written = price_rows_written + ?10,
         bookkeeping_batches = bookkeeping_batches + ?11, check_rows_written = check_rows_written + ?12,
         counter_rows_saved = counter_rows_saved + excluded.counter_rows_saved,
         not_modified_reads = not_modified_reads + ?13`,
    )
    .bind(
      day,
      store,
      region,
      counters.storeCalls,
      counters.productsChecked,
      counters.unchangedBodies,
      counters.changes,
      counters.rejected,
      counters.failures,
      counters.priceRowsWritten,
      counters.bookkeepingBatches,
      counters.checkRowsWritten,
      counters.notModifiedReads ?? 0,
    );
}

export function addRefreshDay(db: D1Database, day: string, store: string, region: string, counters: DayCounters): Promise<D1Result> {
  return refreshDayStatement(db, day, store, region, counters).run();
}

export type RecordRefreshDay = (day: string, store: string, region: string, counters: DayCounters) => Promise<unknown>;

/** Queue-batch telemetry. Price confirmations and leases still commit as each job runs. */
export function collectRefreshDays(db: D1Database) {
  const pending = new Map<string, { day: string; store: string; region: string; counters: DayCounters }>();
  const record: RecordRefreshDay = (day, store, region, counters) => {
    const key = JSON.stringify([day, store, region]);
    const entry = pending.get(key);
    if (entry === undefined) pending.set(key, { day, store, region, counters: { ...counters } });
    else for (const field of Object.keys(counters) as (keyof DayCounters)[]) entry.counters[field] = (entry.counters[field] ?? 0) + (counters[field] ?? 0);
    return Promise.resolve();
  };
  return {
    record,
    async flush() {
      if (pending.size === 0) return;
      await db.batch([...pending.values()].map(({ day, store, region, counters }) =>
        refreshDayStatement(db, day, store, region, counters)));
    },
  };
}

/**
 * Whether a request went through the keyed Steam Web API (api.steampowered.com or any
 * steam-api.com host such as partner.steam-api.com, or a `key` parameter to a Steam host). Prices read that way are never resold (legal doc, Steam limit 6), so
 * the engine refuses to store them at all: they never reach D1, the R2 raw archive or the API.
 */
export function isKeyedSteamWebApi(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  const within = (domain: string) => host === domain || host.endsWith(`.${domain}`);
  // The Web API hosts: public (api.steampowered.com) and publisher (partner.steam-api.com).
  if (host === "api.steampowered.com" || within("steam-api.com")) return true;
  const steamHost = within("steampowered.com") || within("steamcommunity.com");
  return steamHost && [...parsed.searchParams.keys()].some((name) => name.toLowerCase() === "key");
}

export class KeyedSteamWebApiRead extends Error {
  constructor(store: string) {
    super(`${store}: refusing to store prices read through the keyed Steam Web API`);
  }
}

function snapshotOffer(offer: Offer, otherCheckKeys?: string[]) {
  const priced = offer.status === "priced" ? offer : null;
  return {
    productId: offer.productId,
    status: offer.status,
    currency: priced?.currency,
    initialMinor: priced?.initialMinor,
    finalMinor: priced?.finalMinor,
    discountPercent: priced?.discountPercent,
    saleEndsAt: priced?.saleEndsAt,
    stateKey: priced === null ? stateKey(offer) : stateKey({ ...priced, saleEndsAt: null, member: null }),
    keepSaleEnd: priced !== null && priced.saleEndsAt === undefined,
    memberProgram: priced?.member?.program,
    memberMinor: priced?.member?.priceMinor,
    memberEnds: priced?.member?.endsAt,
    keepMember: priced !== null && priced.member === undefined,
    otherCheckKeys,
  };
}

/** Bound the D1 bindings and RETURNING result. A repeated ID stays in input order across groups. */
const PRICE_GROUP_SIZE = 250;

function priceGroups(offers: readonly Offer[]): Offer[][] {
  const groups: Offer[][] = [];
  let group = new Map<string, Offer>();
  for (const offer of offers) {
    if (group.size === PRICE_GROUP_SIZE || group.has(offer.productId)) {
      groups.push([...group.values()]);
      group = new Map();
    }
    group.set(offer.productId, offer);
  }
  if (group.size > 0) groups.push([...group.values()]);
  return groups;
}

export interface ApplyInput {
  region: string;
  /** The price_check row this read confirms (`bucket:<n>` or a listing page key). */
  checkKey: string;
  /** Validated offers; their products count as checked at `fetchedAt`. */
  offers: readonly Offer[];
  /**
   * Products this read covered but did not validate (rejected entries). They keep their
   * committed checked time. Products in neither list drop out of the check row.
   */
  unconfirmedIds: readonly string[];
  /**
   * Products this read confirms, where that differs from `offers`: a signal-only listing writes no
   * prices but confirms the products whose listing is unchanged since their page was read.
   */
  confirmedIds?: readonly string[];
  /**
   * False for reads whose products are confirmed elsewhere (a signal-only store's product pages,
   * confirmed by its listing rows): no check row is written, and the per-check ordering guard is
   * inert, so only price_current's own `changed_at` orders their writes.
   */
  recordCheck?: boolean;
  /**
   * A signal-only store's product read (a product page: when it was asked for; a listing's exact
   * offers: the listing read). Its prices are written only while no newer read of the product is
   * recorded in `listing_signal`, checked at commit time.
   */
  pageReadAt?: number;
  /** Detail UUID must still agree with the accepted listing when the transaction commits. */
  pageProductUuid?: string;
  /** Confirm only while these exact listing signals still have a validated detail. */
  confirmedSignalKeys?: Record<string, string>;
  /**
   * Bookkeeping that must commit with the prices or not at all, run in the same D1 transaction
   * before (`before`) and after (`after`) the price and check statements.
   */
  before?: readonly D1PreparedStatement[];
  after?: readonly D1PreparedStatement[];
  /**
   * Commit only while the store's ship gate is open (stores with a canary), checked inside the
   * transaction. Set by every production entry point (queue consumers, collector ingest).
   */
  requireOpenGate?: boolean;
  /** Other refresh units that can confirm this product, such as Steam's daily and heat batches. */
  crossCheckKeys?: (productId: string) => string[];
  rawResponses: readonly { url: string; body: string }[];
  conditionalArchive?: boolean;
  /** The transport that captured this observation, including relayed listings that only confirm. */
  observationFetchStep?: FetchStep;
  /** Number of upstream 304 responses used to validate this observation. */
  notModifiedReads?: number;
  /** SHA-256 of JSON.stringify(rawResponses): names the stored raw object. */
  bodyHash: string;
  fetchedAt: number;
}

export interface ApplyResult {
  changes: number;
  priceRowsWritten: number;
  checkRowsWritten: number;
  /** Products whose state changed in this read: listing runners read their product pages next. */
  changedProductIds: string[];
}

export type ConfirmedMap = Record<string, number>;

/** Parses a check row's `confirmed` column; anything but an object of id → time is empty. */
export function parseConfirmed(text: string | null | undefined): ConfirmedMap {
  if (typeof text !== "string") {
    return {};
  }
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return {};
    }
    return Object.fromEntries(
      Object.entries(value).filter((entry): entry is [string, number] => Number.isSafeInteger(entry[1])),
    );
  } catch {
    return {};
  }
}

/**
 * Writes one validated read: the raw response to R2, then grouped snapshot inserts and current-row
 * upserts, then the check row, all in one D1 transaction. The SQL guards,
 * not an earlier read, decide what changes, so concurrent or replayed reads cannot leave a price
 * and its confirmation out of step; unchanged offers write no rows. Batch adapters, listing
 * adapters and the collector ingest all end here.
 */
export async function applyOffers(env: WorkerEnv, adapter: StoreAdapter, input: ApplyInput): Promise<ApplyResult> {
  if (input.rawResponses.some((response) => isKeyedSteamWebApi(response.url))) {
    throw new KeyedSteamWebApiRead(adapter.store);
  }
  const db = env.DB;
  const { offers } = input;
  const before = input.before ?? [];
  const after = input.after ?? [];
  const statements: D1PreparedStatement[] = [...before];
  const groups = priceGroups(offers);
  // The key is the digest of the stored bytes. Repeated reads can point to the same evidence.
  const sourceRef = `raw/${adapter.store}/${input.region}/${input.checkKey.replace(/[^a-z0-9_-]/gi, "_")}/${input.bodyHash}.json`;
  const ensureSource = async () => {
    if (input.conditionalArchive || (await env.DATA.head(sourceRef)) === null) {
      await env.DATA.put(sourceRef, JSON.stringify(input.rawResponses), {
        onlyIf: input.conditionalArchive ? new Headers({ "If-None-Match": "*" }) : undefined,
        httpMetadata: { contentType: "application/json" },
        customMetadata: { store: adapter.store, region: input.region, firstFetchedAt: String(input.fetchedAt) },
      });
    }
  };
  if (groups.length > 0) {
    await ensureSource();
    const snapshot = db.prepare(SNAPSHOT_SQL);
    const upsert = db.prepare(CURRENT_SQL);
    // A batch can still echo the HOT discount after its published end without reporting a new end.
    const keepExpiredSaleEnd = adapter.mode === "batch" && adapter.saleEndsAreFirm === true;
    for (const group of groups) {
      const incoming = group.map((offer) => snapshotOffer(offer, input.crossCheckKeys?.(offer.productId)));
      const otherCheckKeys = [...new Set(incoming.flatMap((offer) => offer.otherCheckKeys ?? []))];
      statements.push(
        snapshot.bind(
          JSON.stringify(incoming),
          adapter.store,
          input.region,
          input.fetchedAt,
          adapter.route,
          adapter.priceFetchStep ?? adapter.fetchStep,
          adapter.apiSellable ? 1 : 0,
          sourceRef,
          input.checkKey,
          input.pageReadAt ?? null,
          JSON.stringify(otherCheckKeys),
          input.pageProductUuid ?? null,
          keepExpiredSaleEnd ? 1 : 0,
        ),
        upsert.bind(JSON.stringify(group.map((offer) => offer.productId)), adapter.store, input.region, input.fetchedAt, sourceRef),
      );
    }
  }
  const confirmedIds = input.confirmedIds ?? offers.map((offer) => offer.productId);
  const recordCheck = input.recordCheck !== false;
  const hasRejections = input.unconfirmedIds.length > 0;
  const matchSignals = input.confirmedSignalKeys !== undefined;
  const rejectedBindings = hasRejections || matchSignals ? [JSON.stringify(input.unconfirmedIds)] : [];
  if (recordCheck) statements.push(
    db
      .prepare(checkSuccessSql(hasRejections, matchSignals))
      .bind(
        adapter.store,
        input.region,
        input.checkKey,
        input.fetchedAt,
        input.bodyHash,
        JSON.stringify(confirmedIds),
        ...rejectedBindings,
        ...(matchSignals ? [JSON.stringify(input.confirmedSignalKeys)] : []),
      ),
  );
  const checkIndex = recordCheck ? statements.length - 1 : -1;
  statements.push(...after);
  const alertIndex = groups.length > 0 && adapter.apiSellable ? statements.length : -1;
  if (alertIndex !== -1) statements.push(priceDropAt(db, adapter.store, input.region, input.fetchedAt));
  if (statements.length === 0) return { changes: 0, priceRowsWritten: 0, checkRowsWritten: 0, changedProductIds: [] };
  // A store with a canary writes only while its ship gate is open, checked inside the transaction:
  // a read already in flight when a late canary failure closes the gate commits nothing.
  const gated = input.requireOpenGate === true && adapter.canary !== undefined;
  if (gated) statements.unshift(db.prepare(GATE_OPEN_SQL).bind(adapter.store));
  let results: D1Result<{ product_id: string; confirmed: string }>[];
  try {
    results = await db.batch(statements);
  } catch (error) {
    // The gate check aborts with a generic SQLite error: name it when the gate is in fact closed.
    if (gated && !(await db.prepare("SELECT 1 FROM store_canary WHERE store = ? AND enabled_at IS NOT NULL").bind(adapter.store).first())) {
      throw new CanaryGateClosed(adapter.store);
    }
    throw error;
  }
  const check = checkIndex === -1 ? undefined : results[checkIndex + (gated ? 1 : 0)];
  const result: ApplyResult = {
    changes: 0,
    priceRowsWritten: 0,
    checkRowsWritten: check?.meta.rows_written ?? 0,
    changedProductIds: [],
  };
  const priceStart = before.length + (gated ? 1 : 0);
  for (let index = 0; index < groups.length; index += 1) {
    const snapshot = results[priceStart + index * 2];
    const current = results[priceStart + index * 2 + 1];
    result.priceRowsWritten += (snapshot.meta.rows_written ?? 0) + (current.meta.rows_written ?? 0);
    const changed = new Set(snapshot.results.map((row) => row.product_id));
    result.changes += changed.size;
    for (const offer of groups[index]) {
      if (changed.has(offer.productId)) result.changedProductIds.push(offer.productId);
    }
  }
  if (alertIndex !== -1 && results[alertIndex + (gated ? 1 : 0)].results.length > 0) await notifyPriceDrop(env);
  const committed = matchSignals ? parseConfirmed(check?.results[0]?.confirmed) : null;
  const archivedIds = committed === null ? confirmedIds : confirmedIds.filter((id) => committed[id] === input.fetchedAt);
  if (result.checkRowsWritten > 0 && archivedIds.length > 0 && input.rawResponses.length > 0) {
    // Rejected entries can retain an earlier confirmation in D1 but have no evidence today.
    try {
      // PSN details usually confirm distinct products in a burst. The conditional PUT
      // deduplicates the confirmation without an extra R2 read for each product.
      await archiveConfirmation(env.DATA, {
        store: adapter.store,
        region: input.region,
        checkKey: input.checkKey,
        fetchedAt: input.fetchedAt,
        productIds: archivedIds,
        sourceRoute: adapter.route,
        fetchStep: input.observationFetchStep ?? adapter.fetchStep,
        apiSellable: adapter.apiSellable,
        sourceRef,
        notModifiedReads: input.notModifiedReads ?? 0,
      }, groups.length === 0 ? ensureSource : undefined, input.conditionalArchive === true && groups.length > 0);
    } catch {
      // The next successful read can retry the archive. The price and its check have committed.
      console.warn({ event: "price_heartbeat_archive_failed", store: adapter.store, region: input.region });
    }
  }
  return result;
}

/**
 * Refreshes one bucket of products in one region from a batch adapter: fetch live, validate,
 * and hand the offers to applyOffers. Safe to run twice.
 */
export async function refreshBucket(
  env: WorkerEnv,
  adapter: BatchAdapter,
  message: PriceRefreshMessage,
  fetcher: Fetcher,
  now: () => number,
  options: { requireOpenGate?: boolean; recordDay?: RecordRefreshDay } = {},
): Promise<RefreshOutcome> {
  const db = env.DB;
  const opening = adapter.store === "steam" && message.bucket === STEAM_OPENING_BUCKET;
  if (opening && !isSteamOpeningRefresh(message)) throw new Error("Invalid Steam sale opening refresh");
  const region = adapter.regions.find((candidate) => candidate.code === message.region);
  if (region === undefined) {
    throw new Error(`Unknown region ${message.region} for ${adapter.store}`);
  }
  const checkKey = bucketCheckKey(message.bucket);
  const outcome: RefreshOutcome = {
    result: "unchanged",
    storeCalls: 0,
    productsChecked: 0,
    changes: 0,
    rejected: 0,
    priceRowsWritten: 0,
  };
  const health = await getStoreHealth(db, adapter.store);
  if (isBackingOff(health, now())) {
    return { ...outcome, result: "skipped_backoff" };
  }

  const chunks = chunk(message.productIds, adapter.maxBatch);
  const fetched: { url: string; body: string }[] = [];
  let budget = MAX_BUCKET_BYTES;
  let lastFetchedAt: number | undefined;
  let notModifiedReads = 0;
  try {
    for (const productIds of chunks) {
      const url = adapter.batchUrl(productIds, region);
      outcome.storeCalls += 1;
      // Each read gets what is left of the bucket's budget, so the sum of bodies stays bounded.
      const limit = Math.min(MAX_BATCH_READ_BYTES, budget);
      const read = isKeyedSteamWebApi(url)
        ? { body: await fetchStoreBody(fetcher, url, limit), fetchedAt: now(), notModifiedReads: 0 }
        : await readConditionalGet(
            env.DATA, adapter.store, region.code, url, new Headers(),
            (conditional) => fetchStoreResponse(() => fetcher(url, conditional)),
            (response) => readStoreJson(response, limit, url),
            now,
          );
      // UTF-16 length never exceeds the UTF-8 bytes read, and it is what the isolate holds.
      budget -= read.body.length;
      fetched.push({ url, body: read.body });
      lastFetchedAt = read.fetchedAt;
      notModifiedReads += read.notModifiedReads;
    }
  } catch (error) {
    if (!(error instanceof FetchFailure)) {
      throw error;
    }
    const at = now();
    await recordFailure(env, adapter.store, region.code, checkKey, outcome, error.signal, at, error.blocked, options.recordDay);
    if (error.blocked) {
      await recordBlock(db, adapter.store, error.signal, at);
      return { ...outcome, result: "blocked" };
    }
    throw error;
  }
  const fetchedAt = lastFetchedAt ?? now();
  // The request scope is part of the hash: the same bytes for a different id list are not "unchanged".
  // One serialized copy at a time: with the batch caps and no raw controls (which would escape 6x),
  // bodies + JSON + UTF-8 bytes peak well under the isolate limit.
  const bodyHash = await sha256Hex(JSON.stringify(fetched));
  outcome.productsChecked = message.productIds.length;

  // Every read is parsed and applied: the guarded SQL decides what changes, so there is no
  // "identical body" shortcut that a concurrent commit could leave out of step. The previous hash
  // only feeds the unchanged-bodies counter.
  const previousHash = await db
    .prepare("SELECT body_hash FROM price_check WHERE store = ? AND region = ? AND check_key = ?")
    .bind(adapter.store, region.code, checkKey)
    .first<string | null>("body_hash");
  const unchangedBody = previousHash === bodyHash;

  const offers: Offer[] = [];
  const rejected: { productId: string; reason: string }[] = [];
  try {
    fetched.forEach((entry, index) => {
      const parsed = adapter.parseBatch(entry.body, chunks[index], region);
      offers.push(...parsed.offers);
      rejected.push(...parsed.rejected);
    });
  } catch {
    rejected.push({ productId: "*", reason: "unparseable_body" });
  }
  outcome.rejected = rejected.length;
  // With two paid apps, one valid price is evidence for that app even if its neighbor is missing.
  // Total parse failure still trips the standard block guard.
  const validOpeningPrice = opening && offers.some((offer) => offer.status === "priced");
  if (!validOpeningPrice && offers.length < MIN_PARSE_RATE * message.productIds.length) {
    const signal = `parse_rate_${offers.length}_of_${message.productIds.length}`;
    await recordFailure(env, adapter.store, region.code, checkKey, outcome, signal, fetchedAt, true, options.recordDay);
    await recordBlock(db, adapter.store, signal, fetchedAt);
    return { ...outcome, result: "blocked" };
  }
  if (validOpeningPrice && rejected.length > 0) {
    // Below the normal parse rate: the runbook records the rejected app-market as a source failure.
    console.warn({ event: "steam_sale_opening_partial", region: region.code, rejected });
  }
  if (rejected.length > 0) {
    console.warn({
      event: "price_rejected",
      store: adapter.store,
      region: region.code,
      checkKey,
      rejected: rejected.slice(0, 20),
      count: rejected.length,
    });
  }

  const applied = await applyOffers(env, adapter, {
    region: region.code,
    checkKey,
    offers,
    unconfirmedIds: rejected.map((entry) => entry.productId).filter((id) => id !== "*"),
    rawResponses: fetched,
    notModifiedReads,
    bodyHash,
    requireOpenGate: options.requireOpenGate,
    fetchedAt,
    ...(adapter.store === "steam" && { crossCheckKeys: (id: string) => steamCheckKeys(id).filter((key) => key !== checkKey) }),
  });
  outcome.changes = applied.changes;
  outcome.priceRowsWritten = applied.priceRowsWritten;
  outcome.result = applied.changes > 0 ? "written" : "unchanged";

  if (!opening || rejected.length === 0) await recordRecovery(db, health, fetchedAt);
  const recordDay = options.recordDay ?? addRefreshDay.bind(null, db);
  await recordDay(utcDay(fetchedAt), adapter.store, region.code, {
    storeCalls: outcome.storeCalls,
    productsChecked: outcome.productsChecked,
    unchangedBodies: unchangedBody ? 1 : 0,
    changes: outcome.changes,
    rejected: outcome.rejected,
    failures: 0,
    priceRowsWritten: outcome.priceRowsWritten,
    checkRowsWritten: applied.checkRowsWritten,
    bookkeepingBatches: 1,
    notModifiedReads,
  });
  return outcome;
}

export async function recordFailure(
  env: WorkerEnv,
  store: string,
  region: string,
  checkKey: string | null,
  outcome: Pick<RefreshOutcome, "storeCalls" | "rejected">,
  signal: string,
  at: number,
  blocked = false,
  recordDay: RecordRefreshDay = addRefreshDay.bind(null, env.DB),
): Promise<void> {
  // A null key (a signal-only store's product page) is counted and logged without a check row.
  const check = checkKey === null ? null : await env.DB.prepare(CHECK_FAILURE_SQL).bind(store, region, checkKey, at, signal).run();
  await recordDay(utcDay(at), store, region, {
    checkRowsWritten: check?.meta.rows_written ?? 0,
    storeCalls: outcome.storeCalls,
    productsChecked: 0,
    unchangedBodies: 0,
    changes: 0,
    rejected: outcome.rejected,
    failures: 1,
    priceRowsWritten: 0,
    bookkeepingBatches: 1,
  });
  if (!blocked) console.warn({ event: "price_refresh_failed", store, region, checkKey, signal });
}
