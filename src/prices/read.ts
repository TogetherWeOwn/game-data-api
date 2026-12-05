import type { D1Reader } from "../env";
import { errorResponse, HttpError, json } from "../http";
import { PLANS } from "../plans";
import { cachedRead, readParams } from "../read-cache";
import type { BaseContext, RouteContext } from "../routes";
import { adapterFor, bucketCheckKey, bucketOf, DAY_MS, STALE_AFTER_MS } from "./engine";
import { steamCheckKeys } from "./heat";
import { computeLows, WINDOWS, type HistoryPoint, type Low } from "./lows";
import { parseConfirmed } from "./refresh";
import { currencyExponent } from "./money";
import { operatorStoreStatus } from "./store-status";
import type { StoreAdapter } from "./types";

const LIST_LIMIT_MAX = 1_000;
const HISTORY_LIMIT = 1_000;

interface CurrentRow {
  product_id: string;
  /** The store's own URL slug, for stores whose product pages are not addressable by id (GOG). */
  product_slug: string | null;
  region: string;
  status: "priced" | "no_price" | "unavailable";
  currency: string | null;
  initial_minor: number | null;
  final_minor: number | null;
  discount_percent: number | null;
  changed_at: number;
  sale_ends_at: number | null;
  source_route: string;
  fetch_step: string;
  api_sellable: number;
  source_ref: string;
}

type DisplayPriceRow = Pick<CurrentRow, "status" | "currency" | "initial_minor" | "final_minor" | "discount_percent" | "changed_at" | "sale_ends_at">;

interface StoredCurrentRow extends CurrentRow {
  first_seen_at: number;
  low_currency: string | null;
  low_minor: number | null;
  low_since: number | null;
  /** 1 when an unsellable snapshot exists for the pair (sellable-only reads; else 0). */
  unsellable_history: number;
  /** 1 when the product's first observation came from an unsellable route (sellable-only reads; else 0). */
  first_unsellable: number;
}

interface SnapshotRow extends CurrentRow {
  observed_at: number;
}

interface PairHistoryRow {
  product_id: string;
  region: string;
  points: string;
}

type HistoryTuple = [number, string, string | null, number | null];

/** Per region, at most this many changes since the 12-month window opened (4 reads a day max). */
const WINDOW_HISTORY_LIMIT = 2_000;
/** Changes before the window start read to trace a low's period back to where it began. */
const PERIOD_LOOKBACK = 50;

const iso = (epochMs: number | null): string | null => (epochMs === null ? null : new Date(epochMs).toISOString());

/**
 * Served without an amount: a price nothing has confirmed for STALE_AFTER_MS, and a discount past
 * its stored end at a signal-only store (GMG: the index lags, so only its product page is evidence
 * of the price after the sale) or a store whose published sale ends are firm.
 */
export function staleAt(adapter: StoreAdapter, row: Pick<CurrentRow, "sale_ends_at">, confirmedAt: number): number {
  const freshnessEnd = confirmedAt + STALE_AFTER_MS + 1;
  const firmEnd = adapter.saleEndsAreFirm === true || (adapter.mode === "listing" && adapter.listingIsSignalOnly === true);
  return firmEnd ? Math.min(freshnessEnd, row.sale_ends_at ?? Infinity) : freshnessEnd;
}

function money(row: Pick<CurrentRow, "currency" | "initial_minor" | "final_minor" | "discount_percent">) {
  if (row.currency === null) {
    return null;
  }
  return {
    currency: row.currency,
    exponent: currencyExponent(row.currency),
    initialMinor: row.initial_minor,
    finalMinor: row.final_minor,
    discountPercent: row.discount_percent,
  };
}

function checkedAgoSeconds(checkedAt: number, now: number): number {
  return Math.max(0, Math.floor((now - checkedAt) / 1000));
}

function currentPrice(adapter: StoreAdapter, row: DisplayPriceRow, confirmed: number, now: number) {
  // An unchanged live read can confirm the price without writing a new snapshot.
  const confirmedAt = Math.max(confirmed, row.changed_at);
  const expiresAt = staleAt(adapter, row, confirmedAt);
  const stale = expiresAt <= now;
  const changedAt = iso(row.changed_at);
  return {
    [priceExpiry]: expiresAt,
    status: stale ? "stale" : row.status,
    price: stale ? null : money(row),
    changedAt,
    checkedAt: confirmedAt === row.changed_at ? changedAt : iso(confirmedAt),
    fetched_at: changedAt,
    checked_ago_seconds: checkedAgoSeconds(confirmedAt, now),
  };
}

function provenance(adapter: StoreAdapter, row: CurrentRow, fetchedAt: string | null) {
  return {
    store: adapter.store,
    storeUrl: adapter.productUrl(row.product_id, row.region, row.product_slug),
    route: row.source_route,
    fetchStep: row.fetch_step,
    fetchedAt,
    apiSellable: row.api_sellable === 1,
    sourceRef: row.source_ref,
  };
}

// `sinceExact: false` means the low has held since `since` or earlier (beyond the read's lookback).
const lowJson = (low: Low | null) =>
  low === null ? null : { finalMinor: low.finalMinor, since: iso(low.at), sinceExact: low.exact };

export function parseRegion(adapter: StoreAdapter, url: URL): string | null {
  const region = url.searchParams.get("region");
  if (region === null) {
    return null;
  }
  if (!adapter.regions.some((candidate) => candidate.code === region)) {
    throw new HttpError(400, "invalid_region", `region must be one of ${adapter.regions.map((r) => r.code).join(", ")}`);
  }
  return region;
}

/** Most distinct product ids one batch lookup (`GET /v1/prices/{store}?ids=`) accepts. */
export const BATCH_IDS_MAX = 100;

export type ProductPrice = ReturnType<typeof productPrice>;
const priceExpiry = Symbol("priceExpiry");

/** A stale price's deadline has passed, so its response is re-read on the next request. */
export function earliestPriceExpiry(prices: Iterable<ProductPrice>): number {
  let expiresAt = Infinity;
  for (const price of prices) expiresAt = Math.min(expiresAt, price[priceExpiry]);
  return expiresAt;
}

function productPrice(
  adapter: StoreAdapter,
  row: StoredCurrentRow,
  history: HistoryPoint[],
  confirmed: number,
  now: number,
  sellableOnly: boolean,
  windows: boolean,
) {
  // The slice is the whole history when it starts at the product's first observation.
  // Sellable-only reads (src/offers) keep an unavailable product's lows in the currency they were
  // recorded in; the per-store routes report none for it, as before.
  // Not when that history holds an unsellable price: its currency and start would describe it.
  const unsellableHistory = sellableOnly && row.unsellable_history === 1;
  const lowCurrency = sellableOnly && !unsellableHistory ? row.currency ?? row.low_currency : row.currency;
  const lows =
    lowCurrency === null
      ? null
      : windows
        ? computeLows(history, lowCurrency, now, history.length > 0 && history[0].observed_at === row.first_seen_at)
        // Without history reads (batch game lookups) only the stored all-time low is known.
        : { months12: null, months3: null };
  const current = currentPrice(adapter, row, confirmed, now);
  return {
    region: row.region,
    ...current,
    lows:
      lows === null
        ? null
        : {
            currency: lowCurrency,
            // The first observation's time describes an unsellable read when that one was.
            trackedSince: unsellableHistory || (sellableOnly && row.first_unsellable === 1) ? null : iso(row.first_seen_at),
            allTime:
              // The stored low covers every source: withheld once an unsellable price was recorded.
              row.low_currency === lowCurrency && row.low_minor !== null && row.low_since !== null && row.unsellable_history !== 1
                ? lowJson({ finalMinor: row.low_minor, at: row.low_since, exact: true })
                : null,
            months12: lowJson(lows.months12),
            months3: lowJson(lows.months3),
          },
    provenance: provenance(adapter, row, current.fetched_at),
  };
}

const pairKey = (productId: string, region: string) => `${region}\u0000${productId}`;

/** Keep the third primary-key column seekable for batch stores without HOT pages. */
function bucketChecks(adapter: StoreAdapter): string {
  const buckets = "check_key IN (SELECT value FROM json_each(?3))";
  return adapter.hotListingPlan === undefined ? buckets : `(${buckets} OR check_key NOT LIKE 'bucket:%')`;
}

function productCheckKeys(adapter: StoreAdapter, productId: string): string[] {
  return adapter.store === "steam" ? steamCheckKeys(productId) : [bucketCheckKey(bucketOf(productId))];
}

function canConfirmProduct(adapter: StoreAdapter, checkKey: string, productId: string): boolean {
  // A stale entry in another bucket's map (an older assignment) never confirms a product.
  return adapter.mode !== "batch" || !checkKey.startsWith("bucket:") || productCheckKeys(adapter, productId).includes(checkKey);
}

/** Product ids per history statement, so one statement's result stays far below D1's size limit. */
const HISTORY_IDS_PER_STATEMENT = 10;
/** Per (product, region), the earliest changes from the lookback start that a read keeps. */
const PAIR_HISTORY_LIMIT = WINDOW_HISTORY_LIMIT + PERIOD_LOOKBACK;

/** The statements of one store's current-price read, and how to turn their results into prices. */
export interface CurrentPricesRead {
  statements: D1PreparedStatement[];
  parse(results: readonly D1Result[]): Map<string, ProductPrice[]>;
}

/**
 * Current prices with freshness, lows and provenance for up to BATCH_IDS_MAX products, keyed by
 * product id (absent when nothing is tracked in the requested regions). One D1 batch (one round
 * trip, one snapshot) whatever the id count: the current rows, the check rows that confirm them,
 * and one history statement per HISTORY_IDS_PER_STATEMENT ids. History per tracked (product,
 * region) runs from PERIOD_LOOKBACK changes before the 12-month window (the point in effect and
 * how long its price had run), capped at PAIR_HISTORY_LIMIT rows in SQL. All-time low and
 * first-seen live on the current row.
 */
export async function readCurrentPrices(...args: Parameters<typeof currentPricesRead>): Promise<Map<string, ProductPrice[]>> {
  const read = currentPricesRead(...args);
  return read.parse(await args[0].DB.batch(read.statements));
}

/**
 * readCurrentPrices as statements, so reads of several stores can share one D1 batch: D1 runs a
 * database's requests one at a time, so parallel per-store batches queue behind each other.
 */
export function currentPricesRead(
  env: { DB: D1Reader },
  adapter: StoreAdapter,
  productIds: string[],
  regions: string[],
  now: number,
  sellableOnly = false,
  /** Only these [productId, region] pairs of the ids x regions (deals hydrate the rows they chose). */
  pairs?: readonly (readonly [string, string])[],
  /** False: no history reads, so 12- and 3-month lows are null (bounded cost for batch lookups). */
  windows = true,
): CurrentPricesRead {
  const regionList = JSON.stringify(regions);
  // With exact pairs the rows are looked up by (product_id, region) from the pair list itself, so
  // a page of deals never walks the ids x regions cross product.
  const scope = (ids: string, regionsParam: string, pairsParam: string) =>
    pairs === undefined
      ? `c.product_id IN (SELECT value FROM json_each(${ids})) AND c.region IN (SELECT value FROM json_each(${regionsParam}))`
      : `(c.product_id, c.region) IN (SELECT p.value ->> 0, p.value ->> 1 FROM json_each(${pairsParam}) AS p)`;
  const pairsFor = (ids: readonly string[]) => {
    if (pairs === undefined) return [];
    const wanted = new Set(ids);
    return [JSON.stringify(pairs.filter(([productId]) => wanted.has(productId)))];
  };
  // Per-game views (src/offers) serve only prices the legal doc lets the API resell.
  const sellable = sellableOnly ? "AND c.api_sellable = 1" : "";
  // Unsellable observations are gaps in the lows (computeLows skips any status but `priced`);
  // only an unsellable *price* withholds the stored all-time low.
  const historyStatus = sellableOnly ? "CASE WHEN g.api_sellable = 1 THEN g.status ELSE 'unsellable' END" : "g.status";
  // A primary-key point lookup: the snapshot at the product's first_seen_at.
  const firstUnsellable = sellableOnly
    ? `COALESCE((SELECT 1 - h.api_sellable FROM game_price_snapshot h WHERE h.store = c.store AND h.product_id = c.product_id
         AND h.region = c.region AND h.observed_at = c.first_seen_at), 0)`
    : "0";
  const unsellableHistory = sellableOnly
    ? `EXISTS (SELECT 1 FROM game_price_snapshot h WHERE h.store = c.store AND h.product_id = c.product_id
         AND h.region = c.region AND h.api_sellable = 0 AND h.status = 'priced')`
    : "0";
  const histories: D1PreparedStatement[] = [];
  if (windows) {
    const windowStart = now - WINDOWS.months12;
    // One ordered, limited primary-key range read per pair, starting at its lookback bound.
    // Pack it as tuples to avoid sending and sorting one D1 result row per snapshot.
    const history = env.DB.prepare(
      `WITH bounds AS MATERIALIZED (
         SELECT c.product_id, c.region, COALESCE((
           SELECT h.observed_at FROM game_price_snapshot h
           WHERE h.store = ?1 AND h.product_id = c.product_id AND h.region = c.region AND h.observed_at <= ?4
           ORDER BY h.observed_at DESC LIMIT 1 OFFSET ${PERIOD_LOOKBACK - 1}), 0) AS since
         FROM price_current c
         WHERE c.store = ?1 AND ${scope("?2", "?3", "?5")} ${sellable})
       SELECT b.product_id, b.region, (
         SELECT json_group_array(json_array(observed_at, status, currency, final_minor))
         FROM (
           SELECT g.observed_at, ${historyStatus} AS status, g.currency, g.final_minor
           FROM game_price_snapshot g
           WHERE g.store = ?1 AND g.product_id = b.product_id AND g.region = b.region AND g.observed_at >= b.since
           ORDER BY g.observed_at LIMIT ${PAIR_HISTORY_LIMIT}
         )
       ) AS points
       FROM bounds b`,
    );
    for (let index = 0; index < productIds.length; index += HISTORY_IDS_PER_STATEMENT) {
      const chunk = productIds.slice(index, index + HISTORY_IDS_PER_STATEMENT);
      histories.push(history.bind(adapter.store, JSON.stringify(chunk), regionList, windowStart, ...pairsFor(chunk)));
    }
  }
  // A game batch reads exactly one region. Seek each requested primary key directly
  // and leave ordering to the game view, which looks up offers by product id.
  const singleRegionBatch = sellableOnly && !windows && regions.length === 1 && pairs === undefined;
  const currentIds = singleRegionBatch ? [...new Set(productIds)] : productIds;
  const currentScope = singleRegionBatch ? "c.product_id = wanted.value AND c.region = ?3" : scope("?2", "?3", "?4");
  const statements = [
    env.DB
      .prepare(
        `SELECT c.product_id, c.region, c.status, c.currency, c.initial_minor, c.final_minor, c.discount_percent,
           c.changed_at, c.sale_ends_at, c.source_route, c.fetch_step, c.api_sellable, c.source_ref,
           c.first_seen_at, c.low_currency, c.low_minor, c.low_since,
           ${adapter.productUrlById ? "NULL" : "s.slug"} AS product_slug,
           ${unsellableHistory} AS unsellable_history, ${firstUnsellable} AS first_unsellable
           FROM ${singleRegionBatch ? "json_each(?2) AS wanted CROSS JOIN " : ""}price_current c
           ${adapter.productUrlById ? "" : "LEFT JOIN store_product_slug s ON s.store = c.store AND s.product_id = c.product_id"}
           WHERE c.store = ?1 AND ${currentScope} ${sellable}
           ${singleRegionBatch ? "" : "ORDER BY c.product_id, c.region"}`,
      )
      .bind(adapter.store, JSON.stringify(currentIds), singleRegionBatch ? regions[0] : regionList, ...pairsFor(productIds)),
    // A batch store confirms a product only in its own hash bucket's row (checked per product
    // below) or, with HOT sweeps, on its HOT listing pages; a listing store in whichever page row
    // last listed it, so every row of the store is consulted. The latest time wins.
    adapter.mode === "batch"
      ? env.DB
          .prepare(
            `SELECT region, check_key, confirmed FROM price_check
             WHERE store = ?1 AND region IN (SELECT value FROM json_each(?2))
             AND ${bucketChecks(adapter)}`,
          )
          .bind(
            adapter.store,
            regionList,
            JSON.stringify([...new Set(productIds.flatMap((id) => productCheckKeys(adapter, id)))]),
          )
      : env.DB
          .prepare(
            "SELECT region, check_key, confirmed FROM price_check WHERE store = ?1 AND region IN (SELECT value FROM json_each(?2))",
          )
          .bind(adapter.store, regionList),
    ...histories,
  ];
  return { statements, parse: ([current, checks, ...histories]) => parseCurrentPrices(adapter, productIds, now, sellableOnly, windows, current, checks, histories) };
}

function parseCurrentPrices(
  adapter: StoreAdapter,
  productIds: readonly string[],
  now: number,
  sellableOnly: boolean,
  windows: boolean,
  current: D1Result,
  checks: D1Result,
  histories: readonly D1Result[],
): Map<string, ProductPrice[]> {
  const historyByPair = new Map<string, HistoryPoint[]>();
  for (const result of histories) {
    for (const row of result.results as unknown as PairHistoryRow[]) {
      // The query caps the earliest rows. The low calculator needs them in observation order.
      const points = (JSON.parse(row.points) as HistoryTuple[])
        .sort(([leftAt], [rightAt]) => leftAt - rightAt)
        .map(([observed_at, status, currency, final_minor]) => ({ observed_at, status, currency, final_minor }));
      historyByPair.set(pairKey(row.product_id, row.region), points);
    }
  }
  // Latest confirmation per requested (product, region) across the check rows that may confirm it.
  const confirmedByPair = new Map<string, number>();
  for (const row of checks.results as unknown as { region: string; check_key: string; confirmed: string }[]) {
    const confirmed = parseConfirmed(row.confirmed);
    for (const id of productIds) {
      const at = confirmed[id];
      if (at === undefined || !canConfirmProduct(adapter, row.check_key, id)) {
        continue;
      }
      const key = pairKey(id, row.region);
      confirmedByPair.set(key, Math.max(confirmedByPair.get(key) ?? 0, at));
    }
  }
  const pricesById = new Map<string, ProductPrice[]>();
  for (const row of current.results as unknown as StoredCurrentRow[]) {
    const key = pairKey(row.product_id, row.region);
    const prices = pricesById.get(row.product_id) ?? [];
    pricesById.set(row.product_id, prices);
    prices.push(productPrice(adapter, row, historyByPair.get(key) ?? [], confirmedByPair.get(key) ?? 0, now, sellableOnly, windows));
  }
  return pricesById;
}

function regionsFor(adapter: StoreAdapter, region: string | null): string[] {
  return region === null ? adapter.regions.map((candidate) => candidate.code) : [region];
}

/** GET /v1/prices/{store}/{productId}[?region=] — current price, freshness, lows, provenance. */
async function getProductPrices(c: BaseContext, adapter: StoreAdapter, productId: string, now: number) {
  const region = parseRegion(adapter, c.url);
  return cachedRead(c, ["product-prices", adapter.store, productId, region], now, async () => {
    const prices = (await readCurrentPrices({ DB: c.db ?? c.env.DB }, adapter, [productId], regionsFor(adapter, region), now)).get(productId);
    if (prices === undefined) {
      throw new HttpError(404, "not_tracked", `No ${adapter.store} prices are tracked for ${productId}`);
    }
    return { body: { store: adapter.store, productId, prices }, expiresAt: earliestPriceExpiry(prices) };
  });
}

/**
 * GET /v1/prices/{store}?ids=<id>,<id>…[&region=] — the product route's body for each of up to
 * BATCH_IDS_MAX distinct ids, in request order (duplicates dropped). An untracked id is an item
 * with `prices: null` and `error: "not_tracked"`; a malformed one `error: "invalid_product_id"`.
 * Neither fails the call. One request, one metered unit, whatever the id count.
 */
async function getBatchPrices(c: BaseContext, adapter: StoreAdapter, now: number) {
  const { env, db = env.DB, url } = c;
  for (const name of ["after", "limit"]) {
    if (url.searchParams.has(name)) {
      throw new HttpError(400, "invalid_query", `ids cannot be combined with ${name}`);
    }
  }
  const region = parseRegion(adapter, url);
  const requested = [
    ...new Set(url.searchParams.getAll("ids").flatMap((value) => value.split(",")).map((id) => id.trim()).filter((id) => id !== "")),
  ];
  if (requested.length === 0) {
    throw new HttpError(400, "ids_required", "ids must list at least one product id");
  }
  if (requested.length > BATCH_IDS_MAX) {
    throw new HttpError(400, "too_many_ids", `ids accepts at most ${BATCH_IDS_MAX} distinct product ids`);
  }
  return cachedRead(c, ["batch-prices", adapter.store, region, requested], now, async () => {
    const valid = requested.filter((id) => adapter.productIdPattern.test(id));
    const pricesById = valid.length === 0 ? new Map<string, ProductPrice[]>() : await readCurrentPrices({ DB: db }, adapter, valid, regionsFor(adapter, region), now);
    const items = requested.map((productId) => {
      const prices = pricesById.get(productId);
      if (prices !== undefined) return { store: adapter.store, productId, prices };
      const error = adapter.productIdPattern.test(productId) ? "not_tracked" : "invalid_product_id";
      return { store: adapter.store, productId, prices: null, error };
    });
    return { body: { store: adapter.store, region, items }, expiresAt: earliestPriceExpiry([...pricesById.values()].flat()) };
  });
}

/**
 * GET /v1/prices/{store}/{productId}/history?region=&before=&limit= — recorded changes, newest
 * first, keyset paged: pass the returned `next` (epoch ms) as `before` for older changes.
 */
async function getProductHistory({ db, url, principal }: RouteContext, adapter: StoreAdapter, productId: string, now: number) {
  const region = parseRegion(adapter, url);
  if (region === null) {
    throw new HttpError(400, "region_required", "history needs a region");
  }
  const limit = Number(url.searchParams.get("limit") ?? String(HISTORY_LIMIT));
  if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_LIMIT) {
    throw new HttpError(400, "invalid_limit", `limit must be an integer from 1 to ${HISTORY_LIMIT}`);
  }
  const beforeParam = url.searchParams.get("before");
  const before = beforeParam === null ? Number.MAX_SAFE_INTEGER : Number(beforeParam);
  if (!Number.isSafeInteger(before) || before < 0) {
    throw new HttpError(400, "invalid_before", "before must be an epoch-millisecond integer");
  }
  const days = PLANS[principal.plan].priceHistoryDays;
  const earliest = days === null ? 0 : now - days * DAY_MS;
  const result = await db
    .prepare(
      `SELECT g.*, s.slug AS product_slug FROM game_price_snapshot g INDEXED BY game_price_snapshot_public_history
       LEFT JOIN store_product_slug s ON s.store = g.store AND s.product_id = g.product_id
       WHERE g.store = ?1 AND g.product_id = ?2 AND g.region = ?3
         AND g.observed_at >= ?4 AND g.observed_at < ?5 AND g.api_sellable = 1 AND g.source_route != 'affiliate_feed'
       ORDER BY g.observed_at DESC LIMIT ?6`,
    )
    .bind(adapter.store, productId, region, earliest, before, limit + 1)
    .all<SnapshotRow>();
  if (result.results.length === 0 && beforeParam === null && !(await hasPublicHistory(db, adapter.store, productId, region))) {
    throw new HttpError(404, "not_tracked", `No ${adapter.store} prices are tracked for ${productId} in ${region}`);
  }
  const page = result.results.slice(0, limit);
  const oldest = result.results.at(-1)?.observed_at;
  return {
    body: {
      store: adapter.store,
      productId,
      region,
      changes: page.map((row) => {
        const observedAt = iso(row.observed_at);
        return {
          observedAt,
          fetched_at: observedAt,
          checked_ago_seconds: checkedAgoSeconds(row.observed_at, now),
          status: row.status,
          price: money(row),
          provenance: provenance(adapter, row, observedAt),
        };
      }),
      next: result.results.length > limit ? page[limit - 1].observed_at : null,
    },
    expiresAt: days === null || oldest === undefined ? undefined : oldest + days * DAY_MS + 1,
  };
}

export function hasPublicHistory(db: D1Reader, store: string, productId: string, region: string) {
  return db.prepare(`SELECT 1 AS tracked FROM game_price_snapshot INDEXED BY game_price_snapshot_public_history
    WHERE store = ?1 AND product_id = ?2 AND region = ?3 AND api_sellable = 1 AND source_route != 'affiliate_feed' LIMIT 1`)
    .bind(store, productId, region).first<number>("tracked");
}

export function priceHistory(c: RouteContext) {
  const adapter = storeAdapter(c.params.store);
  const productId = productIdFor(adapter, c.params.productId);
  const now = Date.now();
  return cachedRead(c, ["price-history", adapter.store, productId, ...readParams(c.url, ["region", "before", "limit"])],
    now, () => getProductHistory(c, adapter, productId, now));
}

export type PriceHistory = Awaited<ReturnType<typeof getProductHistory>>["body"];

interface ConfirmationGroup {
  prefix: string;
  ids: readonly string[];
  children: ConfirmationGroup[];
}

function confirmationGroup(ids: readonly string[], depth = 0): ConfirmationGroup {
  const blockSize = 12;
  const first = ids[0];
  const last = ids[ids.length - 1];
  let common = 0;
  while (common < first.length && first[common] === last[common]) common++;
  // A JSON string prefix cannot end halfway through a supplementary Unicode character.
  if (first.charCodeAt(common - 1) >= 0xd800 && first.charCodeAt(common - 1) <= 0xdbff) common--;
  const prefix = first.slice(0, common);
  if (ids.length <= blockSize) return { prefix, ids, children: [] };

  const groups = new Map<string, string[]>();
  for (const id of ids) {
    const next = id.codePointAt(common) ?? 0;
    const key = id.slice(0, common + (next > 0xffff ? 2 : 1));
    const group = groups.get(key) ?? [];
    group.push(id);
    groups.set(key, group);
  }
  const children: ConfirmationGroup[] = [];
  if (depth === 8 || groups.size > 32) {
    // Bound SQLite's expression depth even for irregular IDs. A 1,000-ID page makes at most
    // 84 blocks, so the jsonb_array call stays under D1's 127-argument limit.
    for (let i = 0; i < ids.length; i += blockSize) children.push(confirmationGroup(ids.slice(i, i + blockSize)));
  } else {
    for (const group of groups.values()) children.push(confirmationGroup(group, depth + 1));
  }
  return { prefix, ids: [], children };
}

function confirmationProjection(group: ConfirmationGroup, sqlText: (value: string) => string): string {
  const children = group.children.map((child) => confirmationProjection(child, sqlText));
  const paths = group.ids.map((id) => sqlText("$." + JSON.stringify(id)));
  // A multi-path lookup preserves JSON types, including booleans and missing values.
  if (paths.length === 1) paths.push(paths[0]);
  const result = children.length
    ? `jsonb_array(${children.join(",")})`
    : `jsonb_extract(canonical, ${paths.join(",")})`;
  if (group.prefix === "" || group.ids.length === 1) return result;
  const prefix = sqlText(JSON.stringify(group.prefix).slice(0, -1));
  return `CASE WHEN escaped OR instr(confirmed, ${prefix}) > 0 THEN ${result} END`;
}

function listingCheckStatement(db: D1Reader, store: string, region: string, group: ConfirmationGroup) {
  // Scalar lookups avoid expanding every JSON member into a billable D1 row.
  let projection = confirmationProjection(group, (value) => "'" + value.replaceAll("'", "''") + "'");
  const paths: string[] = [];
  if (new TextEncoder().encode(projection).byteLength > 90_000) {
    // Bind long IDs together to stay below D1's SQL length and parameter limits.
    projection = confirmationProjection(group, (value) => `(?3 ->> ${paths.push(value) - 1})`);
  }
  // The simple case has one timestamp for the entire check. For partial checks, normalize
  // duplicate keys with merge-patch so the last value wins, just as on the full-map read.
  // Keep the subquery as a co-routine so each map is normalized once without another row scan.
  return db.prepare(`SELECT json(${projection}) AS confirmed FROM (
    SELECT confirmed, instr(confirmed, char(92)) > 0 AS escaped,
      CASE WHEN instr(replace(replace(confirmed, '":' || last_success_at || ',', ''), '":' || last_success_at || '}', ''), ':') = 0
        THEN jsonb(confirmed) ELSE jsonb_patch('{}', confirmed) END AS canonical
    FROM price_check WHERE store = ?1 AND region = ?2 LIMIT -1 OFFSET 0
  )`).bind(store, region, ...(paths.length ? [JSON.stringify(paths)] : []));
}

function collectListingConfirmations(value: unknown, group: ConfirmationGroup, times: Map<string, number>) {
  if (!Array.isArray(value)) return;
  for (const [index, child] of group.children.entries()) collectListingConfirmations(value[index], child, times);
  for (const [index, id] of group.ids.entries()) {
    const at: unknown = value[index];
    if (typeof at === "number" && Number.isSafeInteger(at)) times.set(id, Math.max(times.get(id) ?? 0, at));
  }
}

/** GET /v1/prices/{store}?region=&after=&limit= — current prices in product-id order (keyset paged). */
async function listPrices({ env, db = env.DB, url }: BaseContext, adapter: StoreAdapter, now: number) {
  const region = parseRegion(adapter, url);
  if (region === null) {
    throw new HttpError(400, "region_required", "listing needs a region");
  }
  const limitParam = url.searchParams.get("limit") ?? "100";
  const limit = Number(limitParam);
  if (!Number.isInteger(limit) || limit < 1 || limit > LIST_LIMIT_MAX) {
    throw new HttpError(400, "invalid_limit", `limit must be an integer from 1 to ${LIST_LIMIT_MAX}`);
  }
  const after = url.searchParams.get("after") ?? "";
  if (after !== "" && !adapter.productIdPattern.test(after)) {
    throw new HttpError(400, "invalid_after", `after must be a ${adapter.store} product id`);
  }
  // Page ids first; then the page's current rows and the check rows that confirm them are read
  // in one D1 batch (one snapshot), so a refresh committing in between cannot pair an old price
  // with a newer confirmation. A batch store needs only its page's buckets; a listing store
  // checks every refresh unit in the region because products can move between listing pages.
  const page = await db
    .prepare(
      `SELECT product_id FROM price_current WHERE store = ?1 AND region = ?2 AND product_id > ?3
       ORDER BY product_id LIMIT ?4`,
    )
    .bind(adapter.store, region, after, limit)
    .all<{ product_id: string }>();
  const pageIds = page.results.map((row) => row.product_id);
  if (adapter.mode === "listing" && pageIds.length === 0) {
    return { body: { store: adapter.store, region, items: [], next: null }, expiresAt: Infinity };
  }
  const idList = JSON.stringify(pageIds);
  const group = adapter.mode === "listing" ? confirmationGroup(pageIds) : null;
  const [rows, checks] = await db.batch([
    db
      .prepare(
        `SELECT c.product_id, c.status, c.currency, c.initial_minor, c.final_minor,
           c.discount_percent, c.changed_at, c.sale_ends_at, s.slug AS product_slug
           FROM price_current c
           LEFT JOIN store_product_slug s ON s.store = c.store AND s.product_id = c.product_id
           WHERE c.store = ?1 AND c.region = ?2
           AND c.product_id IN (SELECT value FROM json_each(?3)) ORDER BY c.product_id`,
      )
      .bind(adapter.store, region, idList),
    group === null
      ? db
          .prepare(
            `SELECT check_key, confirmed FROM price_check
             WHERE store = ?1 AND region = ?2
             AND ${bucketChecks(adapter)}`,
          )
          .bind(adapter.store, region, JSON.stringify([...new Set(pageIds.flatMap((id) => productCheckKeys(adapter, id)))]))
      : listingCheckStatement(db, adapter.store, region, group),
  ]);
  // Latest confirmation per product across the region's check rows (bucket or listing page).
  const confirmedById = new Map<string, number>();
  const wanted = new Set(pageIds);
  for (const row of checks.results as { check_key: string; confirmed: string | null }[]) {
    if (group !== null) {
      if (row.confirmed !== null) collectListingConfirmations(JSON.parse(row.confirmed), group, confirmedById);
      continue;
    }
    for (const [id, at] of Object.entries(parseConfirmed(row.confirmed))) {
      if (wanted.has(id) && canConfirmProduct(adapter, row.check_key, id)) {
        confirmedById.set(id, Math.max(confirmedById.get(id) ?? 0, at));
      }
    }
  }
  let expiresAt = Infinity;
  const items = (rows.results as (DisplayPriceRow & Pick<CurrentRow, "product_id" | "product_slug">)[]).map((row) => {
    const price = currentPrice(adapter, row, confirmedById.get(row.product_id) ?? 0, now);
    expiresAt = Math.min(expiresAt, price[priceExpiry]);
    return {
      productId: row.product_id,
      storeUrl: adapter.productUrl(row.product_id, region, row.product_slug),
      ...price,
    };
  });
  return {
    body: { store: adapter.store, region, items, next: items.length === limit ? items[items.length - 1].productId : null },
    expiresAt,
  };
}

/**
 * GET /v1/prices/status?days= — refresh volume, D1 writes and route health per store and day, and
 * each store's canary with its last failure text (operator only: /v1/health shows states only).
 */
async function getStatus({ env, url, requestId }: BaseContext, now: number) {
  if (url.searchParams.get("view") === "stores") return json(await operatorStoreStatus(env, now));
  const days = Number(url.searchParams.get("days") ?? "7");
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    return errorResponse(400, "invalid_days", "days must be an integer from 1 to 90", {}, requestId);
  }
  const since = new Date(now - (days - 1) * DAY_MS).toISOString().slice(0, 10);
  const [daily, health, freshness, canaries] = await env.DB.batch([
    env.DB.prepare(
      `SELECT day, store, SUM(store_calls) AS storeCalls, SUM(products_checked) AS productsChecked,
         SUM(unchanged_bodies) AS unchangedBodies, SUM(not_modified_reads) AS notModifiedReads, SUM(changes) AS changes, SUM(rejected) AS rejected,
         SUM(failures) AS failures, SUM(price_rows_written) AS priceRowsWritten,
         SUM(check_rows_written) AS checkRowsWritten,
         SUM(bookkeeping_batches - counter_rows_saved) AS counterRowsWritten
       FROM price_refresh_day WHERE day >= ?1 GROUP BY day, store ORDER BY day DESC, store`,
    ).bind(since),
    env.DB.prepare("SELECT store, state, consecutive_blocks, blocked_until, last_signal FROM store_health"),
    env.DB.prepare(
      `SELECT store, region, COUNT(*) AS checkUnits, SUM(confirmed_count) AS productsTracked,
         MIN(last_success_at) AS oldestSuccess, MAX(last_success_at) AS newestSuccess,
         SUM(last_error IS NOT NULL) AS checkUnitsWithError
       FROM price_check GROUP BY store, region ORDER BY store, region`,
    ),
    env.DB.prepare(
      `SELECT store, runs, passes, streak_runs AS streakRuns, last_run_at AS lastRunAt, last_pass_at AS lastPassAt,
         last_failure AS lastFailure, enabled_at AS gateOpenedAt FROM store_canary ORDER BY store`,
    ),
  ]);
  return json({
    // Price and check rows are what D1 reported per statement, plus one write per counter flush.
    // Not counted: job leases, store-health transitions and seed state (a few rows a day), and a
    // batch whose counter update fails after its price transaction committed.
    d1RowsWrittenIsEstimate: true,
    days: (daily.results as Record<string, number | string>[]).map((row) => ({
      ...row,
      d1RowsWritten: Number(row.priceRowsWritten) + Number(row.checkRowsWritten) + Number(row.counterRowsWritten),
    })),
    health: health.results,
    freshness: (freshness.results as Record<string, number | string | null>[]).map((row) => ({
      ...row,
      oldestSuccess: iso(row.oldestSuccess as number | null),
      newestSuccess: iso(row.newestSuccess as number | null),
    })),
    canaries: (canaries.results as Record<string, number | string | null>[]).map((row) => ({
      ...row,
      lastRunAt: iso(row.lastRunAt as number | null),
      lastPassAt: iso(row.lastPassAt as number | null),
      gateOpenedAt: iso(row.gateOpenedAt as number | null),
    })),
  });
}

export function storeAdapter(store: string | undefined): StoreAdapter {
  const adapter = store === undefined ? null : adapterFor(store);
  if (adapter === null) {
    throw new HttpError(404, "unknown_store", `Unknown store ${store}`);
  }
  return adapter;
}

export function productIdFor(adapter: StoreAdapter, productId: string | undefined): string {
  if (productId === undefined || !adapter.productIdPattern.test(productId)) {
    throw new HttpError(400, "invalid_product_id", `Invalid ${adapter.store} product id`);
  }
  return productId;
}

/** Handlers for the price routes registered in src/api.ts (auth, limits and metering live there). */
export const priceHandlers = {
  /** GET /v1/prices/:store (keyset listing, or a batch lookup with `ids`) */
  list: (c: BaseContext) => {
    const adapter = storeAdapter(c.params.store);
    const now = Date.now();
    return c.url.searchParams.has("ids")
      ? getBatchPrices(c, adapter, now)
      : cachedRead(c, ["price-list", adapter.store, ...readParams(c.url, ["region", "after", "limit"])], now,
        () => listPrices(c, adapter, now));
  },
  /** GET /v1/prices/:store/:productId */
  product: (c: BaseContext) => {
    const adapter = storeAdapter(c.params.store);
    return getProductPrices(c, adapter, productIdFor(adapter, c.params.productId), Date.now());
  },
  /** GET /v1/prices/:store/:productId/history */
  history: priceHistory,
  /** GET /v1/prices/status (operator) */
  status: (c: BaseContext) => getStatus(c, Date.now()),
};
