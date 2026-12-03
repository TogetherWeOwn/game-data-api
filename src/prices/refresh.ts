import type { WorkerEnv } from "../env";
import { bucketCheckKey, sha256Hex, stateKey, utcDay } from "./engine";
import { getStoreHealth, isBackingOff, recordBlock, recordRecovery } from "./health";
import { FetchFailure, MissingRelayBody, type BatchAdapter, type Offer, type PriceRefreshMessage, type StoreAdapter } from "./types";

export type Fetcher = (url: string) => Promise<Response>;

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

export const defaultFetcher: Fetcher = (url) =>
  fetch(url, {
    headers: { Accept: "application/json", "User-Agent": USER_AGENT },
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

/**
 * Reads a store response. Blocks (403, 429, any 5xx, a redirect, a non-JSON page, a timeout, a
 * dropped connection or body) back the whole store off; other 4xx statuses and oversized bodies
 * fail only this read.
 */
export async function fetchStoreBody(fetcher: Fetcher, url: string, limit: number = MAX_BODY_BYTES): Promise<string> {
  let response: Response;
  try {
    response = await fetcher(url);
  } catch (error) {
    if (error instanceof MissingRelayBody) {
      throw error;
    }
    // A store that times out or drops connections is treated like a block: the whole store backs
    // off instead of every queued bucket retrying into it.
    throw new FetchFailure(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network", true);
  }
  if (response.status !== 200) {
    await response.body?.cancel();
    const blocked =
      response.status === 403 || response.status === 429 || response.status >= 500 || (response.status >= 300 && response.status < 400);
    throw new FetchFailure(`http_${response.status}`, blocked);
  }
  let body: string;
  try {
    body = await readBounded(response, limit);
  } catch (error) {
    throw error instanceof FetchFailure ? error : new FetchFailure("body_read_error", true);
  }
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

// A newer successful read of the same check unit (?16) wins, even if it changed nothing.
// ?22 is the read time of a signal-only store's product read (a product page, or a listing's exact
// offer; NULL for every other read): it writes nothing once a newer read of the product is
// recorded in listing_signal, checked in the same statement, so an older read committing late (a
// page relayed after the listing showed the sale ended, or an overtaken listing) changes nothing.
const NO_NEWER_CHECK = `NOT EXISTS (
  SELECT 1 FROM price_check
  WHERE store = ?1 AND region = ?3 AND check_key = ?16 AND last_success_at >= ?4
) AND (?22 IS NULL OR NOT EXISTS (
  SELECT 1 FROM listing_signal WHERE store = ?1 AND region = ?3 AND product_id = ?2 AND read_at > ?22
))`;

// `saleEndsAt: undefined` means the source does not report a sale end (a listing that only the
// product page dates). Then the stored end is kept only for the identical sale (same currency,
// amounts and discount) while it is still ahead; otherwise there is no end. It is resolved here,
// against the row this transaction commits over, so a concurrent extension is never lost.
// ?17 = 1 asks for that inheritance; ?11 is the state key without the sale end.
//
// The members-only price (PS Plus) follows the same rule: `member: undefined` (?21 = 1, a listing
// that does not show it) keeps the stored member price in the same currency while it has not
// ended and is still below the incoming public price; otherwise ?18-?20 are written as given (all
// NULL for "no member price"). Adapters validate the amounts; they are bound as is, never cast.
const STORED_MEMBER = `FROM price_current c
    WHERE c.store = ?1 AND c.product_id = ?2 AND c.region = ?3 AND c.status = 'priced' AND c.currency = ?6
      AND c.member_program IS NOT NULL AND (c.member_price_ends_at IS NULL OR c.member_price_ends_at > ?4)
      AND c.member_price_minor < ?8`;
const RESOLVED_SALE_END = `WITH resolved (sale_end, member_program, member_minor, member_ends) AS (
  SELECT CASE WHEN ?17 = 1 THEN (
    SELECT c.sale_ends_at FROM price_current c
    WHERE c.store = ?1 AND c.product_id = ?2 AND c.region = ?3 AND c.status = 'priced' AND c.currency = ?6
      AND c.initial_minor = ?7 AND c.final_minor = ?8 AND c.discount_percent = ?9 AND c.final_minor < c.initial_minor
      AND c.sale_ends_at > ?4
  ) ELSE CAST(?10 AS INTEGER) END,
  CASE WHEN ?21 = 1 THEN (SELECT c.member_program ${STORED_MEMBER}) ELSE ?18 END,
  CASE WHEN ?21 = 1 THEN (SELECT c.member_price_minor ${STORED_MEMBER}) ELSE ?19 END,
  CASE WHEN ?21 = 1 THEN (SELECT c.member_price_ends_at ${STORED_MEMBER}) ELSE ?20 END
)`;

// The full state key, built exactly like stateKey(): ?11 (the key without sale end or member
// price), the resolved sale end, then the member suffix when there is a member price.
const RESOLVED_KEY = `(?11 || COALESCE(CAST(resolved.sale_end AS INTEGER), '')
  || CASE WHEN resolved.member_program IS NULL THEN '' ELSE '|member:' || resolved.member_program || ':'
    || CAST(resolved.member_minor AS INTEGER) || ':' || COALESCE(CAST(resolved.member_ends AS INTEGER), '') END)`;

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

const SNAPSHOT_SQL = `${RESOLVED_SALE_END}
INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
  final_minor, discount_percent, sale_ends_at, state_key, source_route, fetch_step, api_sellable, source_ref,
  member_program, member_price_minor, member_price_ends_at)
SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, resolved.sale_end, ${RESOLVED_KEY}, ?12, ?13, ?14, ?15,
  resolved.member_program, resolved.member_minor, resolved.member_ends
FROM resolved
WHERE NOT EXISTS (
  SELECT 1 FROM price_current
  WHERE store = ?1 AND product_id = ?2 AND region = ?3
    AND (state_key = ${RESOLVED_KEY} OR changed_at >= ?4)
) AND ${NO_NEWER_CHECK}`;

// The all-time low restarts when the currency changes; its `since` is the start of the latest
// period at that final price (a discount-only change at the same final price is not a new period).
const NEW_PRICED = "excluded.status = 'priced'";
const LOW_RESET = "(price_current.low_currency IS NULL OR price_current.low_currency != excluded.currency)";
const SAME_FINAL_BEFORE = `(price_current.status = 'priced' AND price_current.currency = excluded.currency
  AND price_current.final_minor = excluded.final_minor)`;

// Same guards as SNAPSHOT_SQL, so a snapshot and its current row are written together or not at
// all, and a replayed, out-of-order or superseded read changes nothing.
const CURRENT_SQL = `${RESOLVED_SALE_END}
INSERT INTO price_current (store, product_id, region, changed_at, status, currency, initial_minor,
  final_minor, discount_percent, sale_ends_at, state_key, source_route, fetch_step, api_sellable, source_ref,
  first_seen_at, low_currency, low_minor, low_since, member_program, member_price_minor, member_price_ends_at)
SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, resolved.sale_end, ${RESOLVED_KEY}, ?12, ?13, ?14, ?15, ?4,
  CASE WHEN ?5 = 'priced' THEN ?6 END, CASE WHEN ?5 = 'priced' THEN ?8 END, CASE WHEN ?5 = 'priced' THEN ?4 END,
  resolved.member_program, resolved.member_minor, resolved.member_ends
FROM resolved
WHERE ${NO_NEWER_CHECK}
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
const CHECK_SUCCESS_SQL = `
INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, body_hash, confirmed,
  confirmed_count, last_error)
VALUES (?1, ?2, ?3, ?4, ?4, ?5, (SELECT json_group_object(value, CAST(?4 AS INTEGER)) FROM json_each(?6)),
  json_array_length(?6), NULL)
ON CONFLICT (store, region, check_key) DO UPDATE SET
  checked_at = MAX(price_check.checked_at, ?4), last_success_at = ?4, body_hash = ?5,
  confirmed = (
    SELECT json_group_object(id, at) FROM (
      SELECT value AS id, CAST(?4 AS INTEGER) AS at FROM json_each(?6)
      UNION ALL
      SELECT rejected.value, json_extract(price_check.confirmed, '$."' || rejected.value || '"')
      FROM json_each(?7) AS rejected
      WHERE json_extract(price_check.confirmed, '$."' || rejected.value || '"') IS NOT NULL
    )
  ),
  confirmed_count = json_array_length(?6) + (
    SELECT COUNT(*) FROM json_each(?7) AS rejected
    WHERE json_extract(price_check.confirmed, '$."' || rejected.value || '"') IS NOT NULL
  ),
  last_error = CASE WHEN price_check.checked_at > ?4 THEN price_check.last_error ELSE NULL END
WHERE price_check.last_success_at IS NULL OR price_check.last_success_at < ?4`;

const CHECK_FAILURE_SQL = `
INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, body_hash, last_error)
VALUES (?1, ?2, ?3, ?4, NULL, NULL, ?5)
ON CONFLICT (store, region, check_key) DO UPDATE SET
  checked_at = MAX(price_check.checked_at, ?4),
  last_error = CASE WHEN ?4 >= price_check.checked_at THEN ?5 ELSE price_check.last_error END`;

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
}

export function addRefreshDay(
  db: D1Database,
  day: string,
  store: string,
  region: string,
  counters: DayCounters,
): Promise<D1Result> {
  return db
    .prepare(
      `INSERT INTO price_refresh_day (day, store, region, store_calls, products_checked, unchanged_bodies,
         changes, rejected, failures, price_rows_written, bookkeeping_batches, check_rows_written)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
       ON CONFLICT (day, store, region) DO UPDATE SET
         store_calls = store_calls + ?4, products_checked = products_checked + ?5,
         unchanged_bodies = unchanged_bodies + ?6, changes = changes + ?7, rejected = rejected + ?8,
         failures = failures + ?9, price_rows_written = price_rows_written + ?10,
         bookkeeping_batches = bookkeeping_batches + ?11, check_rows_written = check_rows_written + ?12`,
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
    )
    .run();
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

function offerBindings(
  adapter: StoreAdapter,
  region: string,
  checkKey: string,
  offer: Offer,
  observedAt: number,
  sourceRef: string,
  pageReadAt: number | undefined,
): unknown[] {
  const priced = offer.status === "priced";
  const member = priced ? offer.member : null;
  return [
    adapter.store,
    offer.productId,
    region,
    observedAt,
    offer.status,
    priced ? offer.currency : null,
    priced ? offer.initialMinor : null,
    priced ? offer.finalMinor : null,
    priced ? offer.discountPercent : null,
    priced ? (offer.saleEndsAt ?? null) : null,
    // The key without sale end or member price; SQL appends both once resolved (RESOLVED_KEY).
    priced ? stateKey({ ...offer, saleEndsAt: null, member: null }) : stateKey(offer),
    adapter.route,
    adapter.priceFetchStep ?? adapter.fetchStep,
    adapter.apiSellable ? 1 : 0,
    sourceRef,
    checkKey,
    priced && offer.saleEndsAt === undefined ? 1 : 0,
    member?.program ?? null,
    member?.priceMinor ?? null,
    member?.endsAt ?? null,
    priced && offer.member === undefined ? 1 : 0,
    pageReadAt ?? null,
  ];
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
  rawResponses: readonly { url: string; body: string }[];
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
 * Writes one validated read: the raw response to R2, then for every offer a guarded snapshot
 * insert and current-row upsert, then the check row, all in one D1 transaction. The SQL guards,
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
  if (offers.length > 0) {
    // Content-addressed raw archive: the key is the digest of exactly the stored bytes, so a key
    // never changes content and an identical response is stored once.
    const sourceRef = `raw/${adapter.store}/${input.region}/${input.checkKey.replace(/[^a-z0-9_-]/gi, "_")}/${input.bodyHash}.json`;
    if ((await env.DATA.head(sourceRef)) === null) {
      await env.DATA.put(sourceRef, JSON.stringify(input.rawResponses), {
        httpMetadata: { contentType: "application/json" },
        customMetadata: { store: adapter.store, region: input.region, firstFetchedAt: String(input.fetchedAt) },
      });
    }
    const snapshot = db.prepare(SNAPSHOT_SQL);
    const upsert = db.prepare(CURRENT_SQL);
    for (const offer of offers) {
      const bindings = offerBindings(adapter, input.region, input.checkKey, offer, input.fetchedAt, sourceRef, input.pageReadAt);
      statements.push(snapshot.bind(...bindings), upsert.bind(...bindings));
    }
  }
  const recordCheck = input.recordCheck !== false;
  if (recordCheck) statements.push(
    db
      .prepare(CHECK_SUCCESS_SQL)
      .bind(
        adapter.store,
        input.region,
        input.checkKey,
        input.fetchedAt,
        input.bodyHash,
        JSON.stringify(input.confirmedIds ?? offers.map((offer) => offer.productId)),
        JSON.stringify(input.unconfirmedIds),
      ),
  );
  const checkIndex = recordCheck ? statements.length - 1 : -1;
  statements.push(...after);
  if (statements.length === 0) return { changes: 0, priceRowsWritten: 0, checkRowsWritten: 0, changedProductIds: [] };
  // A store with a canary writes only while its ship gate is open, checked inside the transaction:
  // a read already in flight when a late canary failure closes the gate commits nothing.
  const gated = input.requireOpenGate === true && adapter.canary !== undefined;
  if (gated) statements.unshift(db.prepare(GATE_OPEN_SQL).bind(adapter.store));
  let results: D1Result[];
  try {
    results = await db.batch(statements);
  } catch (error) {
    // The gate check aborts with a generic SQLite error: name it when the gate is in fact closed.
    if (gated && !(await db.prepare("SELECT 1 FROM store_canary WHERE store = ? AND enabled_at IS NOT NULL").bind(adapter.store).first())) {
      throw new CanaryGateClosed(adapter.store);
    }
    throw error;
  }
  const result: ApplyResult = {
    changes: 0,
    priceRowsWritten: 0,
    checkRowsWritten: checkIndex === -1 ? 0 : (results[checkIndex + (gated ? 1 : 0)].meta.rows_written ?? 0),
    changedProductIds: [],
  };
  const priceStart = before.length + (gated ? 1 : 0);
  for (let index = 0; index < offers.length * 2; index += 1) {
    const priced = results[priceStart + index];
    result.priceRowsWritten += priced.meta.rows_written ?? 0;
    // Even indexes are snapshot inserts: each one that wrote a row is one real change.
    if (index % 2 === 0 && priced.meta.changes > 0) {
      result.changes += 1;
      result.changedProductIds.push(offers[index / 2].productId);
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
  options: { requireOpenGate?: boolean } = {},
): Promise<RefreshOutcome> {
  const db = env.DB;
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
  try {
    for (const productIds of chunks) {
      const url = adapter.batchUrl(productIds, region);
      outcome.storeCalls += 1;
      // Each read gets what is left of the bucket's budget, so the sum of bodies stays bounded.
      const body = await fetchStoreBody(fetcher, url, Math.min(MAX_BATCH_READ_BYTES, budget));
      // UTF-16 length never exceeds the UTF-8 bytes read, and it is what the isolate holds.
      budget -= body.length;
      fetched.push({ url, body });
    }
  } catch (error) {
    if (!(error instanceof FetchFailure)) {
      throw error;
    }
    await recordFailure(env, adapter.store, region.code, checkKey, outcome, error.signal, now());
    if (error.blocked) {
      await recordBlock(db, adapter.store, error.signal, now());
      return { ...outcome, result: "blocked" };
    }
    throw error;
  }
  const fetchedAt = now();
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
  if (offers.length < MIN_PARSE_RATE * message.productIds.length) {
    const signal = `parse_rate_${offers.length}_of_${message.productIds.length}`;
    await recordFailure(env, adapter.store, region.code, checkKey, outcome, signal, fetchedAt);
    await recordBlock(db, adapter.store, signal, fetchedAt);
    return { ...outcome, result: "blocked" };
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
    bodyHash,
    requireOpenGate: options.requireOpenGate,
    fetchedAt,
  });
  outcome.changes = applied.changes;
  outcome.priceRowsWritten = applied.priceRowsWritten;
  outcome.result = applied.changes > 0 ? "written" : "unchanged";

  await recordRecovery(db, health, fetchedAt);
  await addRefreshDay(db, utcDay(fetchedAt), adapter.store, region.code, {
    storeCalls: outcome.storeCalls,
    productsChecked: outcome.productsChecked,
    unchangedBodies: unchangedBody ? 1 : 0,
    changes: outcome.changes,
    rejected: outcome.rejected,
    failures: 0,
    priceRowsWritten: outcome.priceRowsWritten,
    checkRowsWritten: applied.checkRowsWritten,
    bookkeepingBatches: 1,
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
): Promise<void> {
  // A null key (a signal-only store's product page) is counted and logged without a check row.
  const check = checkKey === null ? null : await env.DB.prepare(CHECK_FAILURE_SQL).bind(store, region, checkKey, at, signal).run();
  await addRefreshDay(env.DB, utcDay(at), store, region, {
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
  console.warn({ event: "price_refresh_failed", store, region, checkKey, signal });
}
