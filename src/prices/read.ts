import type { D1Reader } from "../env";
import { errorResponse, HttpError, json } from "../http";
import { PLANS } from "../plans";
import { cachedRead, readParams } from "../read-cache";
import type { BaseContext, Principal, RouteContext } from "../routes";
import { adapterFor, DAY_MS, STALE_AFTER_MS } from "./engine";
import { eshopChecks } from "./eshop-confirmations";
import { productCheckKeys } from "./heat";
import { computeLows, WINDOWS, type HistoryPoint, type Low } from "./lows";
import {
  eligibleLow,
  foreignGapsSql,
  lowBounds,
  lowBoundsSql,
  lowSource,
  PERIOD_LOOKBACK,
  replayLow,
  replaySql,
  type Replay,
} from "./low-replay";
import { parseConfirmed } from "./refresh";
import { currencyExponent, isValidPriceAmounts, MAX_MINOR } from "./money";
import { operatorStoreStatus } from "./store-status";
import type { OfferStatus, StoreAdapter } from "./types";

const LIST_LIMIT_MAX = 1_000;
const HISTORY_LIMIT = 1_000;

interface CurrentRow {
  product_id: string;
  product_slug: string | null;
  region: string;
  status: OfferStatus;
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

/** What a read does with a price we may not resell: serve it, withhold its amounts, or omit its row. */
type UnsellablePrices = "serve" | "withhold" | "omit";

type PriceContext = BaseContext & { principal?: Principal };

const unsellableFor = ({ principal }: PriceContext): UnsellablePrices =>
  principal?.entitlements.has("display") ? "serve" : "withhold";

type DisplayPriceRow = Pick<
  CurrentRow,
  | "status"
  | "currency"
  | "initial_minor"
  | "final_minor"
  | "discount_percent"
  | "changed_at"
  | "sale_ends_at"
  | "source_route"
  | "api_sellable"
>;

interface StoredCurrentRow extends CurrentRow {
  /** The lowest price we may not resell as [final_minor, observed_at], read only where it may be served. */
  unsellable_low: string | null;
  first_seen_at: number;
  low_currency: string | null;
  cached_low: string | null;
  bounds: string;
  reset_at: number | null;
  low_replay_from: number | null;
  unsellable_history: number;
  first_unsellable: number;
}

interface SnapshotRow extends CurrentRow {
  observed_at: number;
}

// Listing and check reads exclude sellable-marked affiliate rows.
const CURRENT_READABLE = "(c.api_sellable = 0 OR c.source_route != 'affiliate_feed')";
const CHECK_READABLE = "(api_sellable IS 0 OR source_route IS NOT 'affiliate_feed')";
// Internal history includes private points and legacy feed snapshots moved by 0052.
// An ordinary late public point can never establish a low.
const unsellablePoints = (pair: string) =>
  `price_point p WHERE p.store = ?1 AND p.product_id = ${pair}.product_id AND p.region = ${pair}.region AND (p.api_sellable = 0 OR (p.check_key = '' AND p.source_route = 'affiliate_feed'))`;

// A point without a recorded sellability or route is only stored for a price already public.
const POINT_PUBLIC = "g.api_sellable IS NOT 0 AND g.source_route IS NOT 'affiliate_feed'";

/** A point keeps NULL where its read recorded no source, route, fetch step or sellability. */
interface PointRow extends Omit<
  SnapshotRow,
  "source_ref" | "source_route" | "fetch_step" | "api_sellable"
> {
  source_ref: string | null;
  source_route: SnapshotRow["source_route"] | null;
  fetch_step: SnapshotRow["fetch_step"] | null;
  api_sellable: number | null;
  conflict: number;
}

interface PairHistoryRow {
  product_id: string;
  region: string;
  points: string;
}

type HistoryTuple = [number, string, string | null, number | null, number | null];

const WINDOW_HISTORY_LIMIT = 2_000;

const iso = (epochMs: number | null): string | null =>
  epochMs === null ? null : new Date(epochMs).toISOString();

function money(
  row: Pick<CurrentRow, "currency" | "initial_minor" | "final_minor" | "discount_percent">,
) {
  if (
    !isValidPriceAmounts(row.currency, row.initial_minor, row.final_minor, row.discount_percent)
  ) {
    return null;
  }
  return {
    currency: row.currency!,
    exponent: currencyExponent(row.currency!),
    initialMinor: row.initial_minor!,
    finalMinor: row.final_minor!,
    discountPercent: row.discount_percent!,
  };
}

function checkedAgoSeconds(checkedAt: number, now: number): number {
  return Math.max(0, Math.floor((now - checkedAt) / 1000));
}

function currentPrice(
  store: string,
  row: DisplayPriceRow,
  confirmed: number,
  now: number,
  unsellable: UnsellablePrices,
) {
  const confirmedAt = Math.max(confirmed, row.changed_at);
  // Older 2Game Workers omitted the book horizon for giveaways. A later
  // check cannot recover it, including during a rolling upgrade.
  const unknownEnd = store === "2game" && row.final_minor === 0 && row.sale_ends_at === null;
  const expiresAt = unknownEnd
    ? 0
    : Math.min(confirmedAt + STALE_AFTER_MS + 1, row.sale_ends_at ?? Infinity);
  const stale = expiresAt <= now;
  const withheld =
    unsellable !== "serve" &&
    (row.api_sellable !== 1 || row.source_route === "affiliate_feed") &&
    row.status === "priced";
  const changedAt = iso(row.changed_at);
  const amount = stale || withheld ? null : money(row);
  const status = stale
    ? "stale"
    : row.status === "priced" && amount === null
      ? "no_price"
      : row.status;
  return {
    [priceExpiry]: expiresAt,
    status,
    price: amount,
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

// A rolling window can see a price change across the same missing start.
const lowJson = (low: Low | null, allTime?: Low | null) =>
  low === null
    ? null
    : {
        finalMinor: low.finalMinor,
        since: iso(low.at),
        sinceExact: low.exact && (allTime?.at !== low.at || allTime.exact),
      };

export function parseRegion(adapter: StoreAdapter, url: URL): string | null {
  const region = url.searchParams.get("region");
  if (region === null) {
    return null;
  }
  if (!adapter.regions.some((candidate) => candidate.code === region)) {
    throw new HttpError(
      400,
      "invalid_region",
      `region must be one of ${adapter.regions.map((r) => r.code).join(", ")}`,
    );
  }
  return region;
}

export const BATCH_IDS_MAX = 100;

export type ProductPrice = ReturnType<typeof productPrice>;
const priceExpiry = Symbol("priceExpiry");

export function earliestPriceExpiry(prices: Iterable<ProductPrice>): number {
  let expiresAt = Infinity;
  for (const price of prices) expiresAt = Math.min(expiresAt, price[priceExpiry]);
  return expiresAt;
}

// A cached low can change as soon as the opening instant crosses a sale end
// or the next observation, even if the current price is still fresh.
function windowExpiry(history: HistoryPoint[], now: number, duration: number) {
  const start = now - duration;
  const index = history.findLastIndex((point) => point.observed_at <= start);
  const saleEnd = history[index]?.sale_ends_at ?? Infinity;
  const next = history[index + 1]?.observed_at ?? Infinity;
  return Math.min(saleEnd > start ? saleEnd : Infinity, next) + duration;
}

function productPrice(
  adapter: StoreAdapter,
  row: StoredCurrentRow,
  history: HistoryPoint[],
  confirmed: number,
  now: number,
  unsellable: UnsellablePrices,
  windows: boolean,
) {
  const unsellableHistory = row.unsellable_history === 1;
  const lowCurrency =
    unsellable === "omit" && !unsellableHistory ? (row.currency ?? row.low_currency) : row.currency;
  const latest =
    row.status === "priced" &&
    (unsellable === "serve" || (row.api_sellable === 1 && row.source_route !== "affiliate_feed")) &&
    isValidPriceAmounts(row.currency, row.initial_minor, row.final_minor, row.discount_percent)
      ? row.final_minor
      : null;
  // The extra oldest row signals overflow. The remaining suffix still
  // covers any window whose opening instant it reaches.
  const truncated = history.length > PAIR_HISTORY_LIMIT;
  if (truncated) history.shift();
  // A missing latest snapshot can be supplied by the current observation.
  if (
    windows &&
    row.changed_at <= now &&
    (history.at(-1)?.observed_at ?? -Infinity) < row.changed_at &&
    latest !== null
  ) {
    history.push({
      observed_at: row.changed_at,
      sale_ends_at: row.sale_ends_at,
      status: row.status,
      currency: row.currency,
      final_minor: latest,
    });
  }
  const fromStart = history[0]?.observed_at === row.first_seen_at;
  const rolling =
    windows && !(unsellable === "withhold" && row.api_sellable === 0) && lowCurrency !== null
      ? computeLows(history, lowCurrency, now, fromStart)
      : null;
  if (truncated && rolling) {
    if (rolling.trackedSince > now - WINDOWS.months12) rolling.months12 = null;
    if (rolling.trackedSince > now - WINDOWS.months3) rolling.months3 = null;
  }
  const check = lowBounds(row.bounds, windows);
  const reset = history.findLast(
    (point) => point.final_minor !== null && point.currency !== lowCurrency,
  );
  const resetAt = reset?.observed_at ?? row.reset_at ?? -Infinity;
  let allTime = check(
    lowCurrency !== null &&
      row.low_currency === lowCurrency &&
      row.cached_low !== null &&
      !unsellableHistory
      ? cachedLow(
          row.cached_low,
          lowCurrency,
          row,
          latest,
          fromStart && history.at(-1)?.observed_at === row.changed_at ? rolling : null,
        )
      : null,
    resetAt,
    Infinity,
    "current",
  );
  if (row.unsellable_low !== null) {
    const [finalMinor, at] = JSON.parse(row.unsellable_low) as [number, number];
    if (
      at >= (row.low_replay_from ?? -Infinity) &&
      (allTime === null || finalMinor < allTime.finalMinor)
    )
      allTime = check({ finalMinor, at, exact: true }, resetAt, Infinity, "current");
  }
  const current = currentPrice(adapter.store, row, confirmed, now, unsellable);
  // A concurrent refresh may already have written changes after this request began.
  if (windows && row.changed_at > now) {
    current[priceExpiry] = now;
  } else if (rolling) {
    current[priceExpiry] = Math.min(
      current[priceExpiry],
      windowExpiry(history, now, WINDOWS.months12),
      windowExpiry(history, now, WINDOWS.months3),
    );
  }
  return {
    region: row.region,
    ...current,
    lows:
      lowCurrency === null ||
      currencyExponent(lowCurrency) === null ||
      (windows &&
        rolling === null &&
        allTime === null &&
        !unsellableHistory &&
        row.source_route !== "affiliate_feed")
        ? null
        : {
            currency: lowCurrency,
            trackedSince:
              unsellableHistory || row.first_unsellable === 1 ? null : iso(row.first_seen_at),
            allTime: lowJson(allTime),
            months12: lowJson(check(rolling?.months12 ?? null, now - WINDOWS.months12), allTime),
            months3: lowJson(check(rolling?.months3 ?? null, now - WINDOWS.months3), allTime),
          },
    provenance: provenance(adapter, row, current.fetched_at),
  };
}

// A legacy writer could carry low_since through an invalid observation at the same
// price. Check the latest run backwards, keeping ineligible observations as breaks.
function cachedLow(
  value: string,
  currency: string,
  row: StoredCurrentRow,
  latest: number | null,
  full: ReturnType<typeof computeLows>,
): Low | null {
  const low = JSON.parse(value) as Replay | (Low & { period?: (number | null)[] });
  if ("points" in low) {
    // Reuse the rolling query only when it covers both ends. An absent
    // minimum inside that range still needs independent corroboration.
    const candidate = full !== null ? full.allTime : replayLow(low, currency, row.first_seen_at);
    if (!candidate || (row.low_replay_from !== null && candidate.at < row.low_replay_from))
      return null;
    if (full !== null && low.missing !== null)
      return candidate.finalMinor === low.missing ? { ...candidate, exact: false } : null;
    return candidate;
  }
  if (!low.period) return low;
  let start = latest === low.finalMinor ? row.changed_at : null;
  for (const at of low.period) {
    if (at !== null) start = at;
    else if (start !== null) return { finalMinor: low.finalMinor, at: start, exact: true };
  }
  if (low.period.length === PERIOD_LOOKBACK && start !== low.at) {
    return { finalMinor: low.finalMinor, at: start ?? low.at, exact: false };
  }
  return low;
}

// Seek the latest public tie within the cached run, even if an earlier
// currency run has a lower minimum. Feed prices need the actual history.
const periodEnd = (serve: boolean) =>
  serve
    ? "c.changed_at"
    : `coalesce((
  SELECT CASE WHEN q.final_minor = c.low_minor THEN q.observed_at END
  FROM price_history_candidate q
  WHERE q.store = c.store AND q.product_id = c.product_id AND q.region = c.region
    AND q.currency = c.low_currency AND q.observed_at BETWEEN c.low_since AND c.changed_at
    AND c.final_minor IS NOT c.low_minor
  ORDER BY q.observed_at LIMIT 1
), c.changed_at)`;

const cachedPeriodSql = (serve: boolean) => `(
  SELECT json_group_array(point) FROM (
    SELECT CASE WHEN h.currency = c.low_currency AND h.final_minor = c.low_minor
      AND ${eligibleLow("h", serve)} THEN h.observed_at END AS point
    FROM game_price_snapshot h
    WHERE h.store = c.store AND h.product_id = c.product_id AND h.region = c.region
      AND h.observed_at BETWEEN c.low_since AND ${periodEnd(serve)} AND ${lowSource("h", serve)}
    ORDER BY h.observed_at DESC LIMIT ${PERIOD_LOOKBACK}
  )
)`;

// The last transition into the cached currency ends the preceding run.
// A transition away from it is itself evidence against the cached low.
const lastResetSql = (serve: boolean) => `(
  SELECT CASE WHEN h.currency = c.low_currency THEN h.previous_at ELSE h.observed_at END
  FROM price_currency_change h
  WHERE h.store=c.store AND h.product_id=c.product_id AND h.region=c.region
    AND h.internal=${serve ? 1 : 0} AND h.observed_at <= c.changed_at
  ORDER BY h.observed_at DESC LIMIT 1
)`;

// A retained or pruned internal-only reset can explain the legacy floor.
// 0028 keeps a lifetime minimum for every public currency even after deletion.
// Any foreign entry leaves open the possibility of a deleted public reset.
const replayFloorSql = (serve: boolean, windows: boolean) =>
  serve
    ? "c.low_replay_from"
    : `CASE
  WHEN c.low_replay_from IS NOT NULL AND (${lastResetSql(true)} < c.low_replay_from
    OR ${hiddenResetSql(windows, "c.low_replay_from")})
    AND ${lastResetSql(false)} IS NULL AND NOT EXISTS (
      SELECT 1 FROM price_history_minimum m
      WHERE m.store=c.store AND m.product_id=c.product_id AND m.region=c.region
        AND m.scope='all-time' AND m.currency != c.low_currency
    ) THEN NULL ELSE c.low_replay_from END`;

// A pruned feed reset disappears from the transition index but may still
// have shortened the shared cache. Larger gap sets are withheld by lowBounds.
const hiddenResetSql = (windows: boolean, before = "c.low_since") => `EXISTS (
  SELECT 1 FROM (${foreignGapsSql("store=c.store AND product_id=c.product_id AND region=c.region", "c.low_currency")} LIMIT ${windows ? PERIOD_LOOKBACK : 1}) g
  WHERE g.observed_at < ${before} AND NOT (${lowSource("g", false)})
)`;

// 0076 sets the replay floor to first_seen_at for a disproven legacy reset.
// When the source snapshot is gone, a matching current observation can
// still establish eligibility. The cached amount alone cannot do so.
// A newer internal reset can discard an earlier public minimum. Replay
// public observations when the shared cache covers only that shorter run.
const cachedLowSql = (
  serve: boolean,
  windows: boolean,
) => `CASE WHEN c.low_minor BETWEEN 0 AND ${MAX_MINOR} THEN
  CASE WHEN c.low_replay_from IS NOT c.first_seen_at AND coalesce((
    SELECT h.currency = c.low_currency AND h.final_minor = c.low_minor AND ${eligibleLow("h", serve)} FROM game_price_snapshot h
    WHERE h.store = c.store AND h.product_id = c.product_id AND h.region = c.region
      AND h.observed_at = c.low_since
  ), c.changed_at = c.low_since AND c.currency = c.low_currency AND c.final_minor = c.low_minor
      AND ${eligibleLow("c", serve)})
    ${
      serve
        ? `AND NOT EXISTS (SELECT 1 FROM ${unsellablePoints("c")}
      AND p.check_key = '' AND p.observed_at BETWEEN c.low_since AND c.changed_at
      AND p.currency != c.low_currency AND ${eligibleLow("p", true)})`
        : `AND coalesce(${lastResetSql(true)}, -1) <= coalesce(${lastResetSql(false)}, -1) AND NOT ${hiddenResetSql(windows)}`
    }
    THEN json_object('finalMinor', c.low_minor, 'at', c.low_since, 'exact', json('true'),
      'period', CASE WHEN c.low_since < c.changed_at THEN json(${cachedPeriodSql(serve)}) END)
    ELSE ${replaySql("current", serve)}
  END
END`;

const pairKey = (productId: string, region: string) => `${region}\u0000${productId}`;

function bucketChecks(adapter: StoreAdapter): string {
  const buckets = "check_key IN (SELECT value FROM json_each(?3))";
  return adapter.hotListingPlan === undefined
    ? buckets
    : `(${buckets} OR check_key NOT LIKE 'bucket:%')`;
}

function canConfirmProduct(adapter: StoreAdapter, checkKey: string, productId: string): boolean {
  return (
    adapter.mode !== "batch" ||
    !checkKey.startsWith("bucket:") ||
    productCheckKeys(adapter, productId).includes(checkKey)
  );
}

/** Product ids per history statement, so one statement's result stays far below D1's size limit. */
const HISTORY_IDS_PER_STATEMENT = 10;
const PAIR_HISTORY_LIMIT = WINDOW_HISTORY_LIMIT + PERIOD_LOOKBACK;

export interface CurrentPricesRead {
  statements: D1PreparedStatement[];
  parse(results: readonly D1Result[]): Map<string, ProductPrice[]>;
}

export async function readCurrentPrices(
  ...args: Parameters<typeof currentPricesRead>
): Promise<Map<string, ProductPrice[]>> {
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
  unsellable: UnsellablePrices = "withhold",
  pairs?: readonly (readonly [string, string])[],
  windows = true,
): CurrentPricesRead {
  const regionList = JSON.stringify(regions);
  const scope = (ids: string, regionsParam: string, pairsParam: string) =>
    pairs === undefined
      ? `c.product_id IN (SELECT value FROM json_each(${ids})) AND c.region IN (SELECT value FROM json_each(${regionsParam}))`
      : `(c.product_id, c.region) IN (SELECT p.value ->> 0, p.value ->> 1 FROM json_each(${pairsParam}) AS p)`;
  const pairsFor = (ids: readonly string[]) => {
    if (pairs === undefined) return [];
    const wanted = new Set(ids);
    return [JSON.stringify(pairs.filter(([productId]) => wanted.has(productId)))];
  };
  // Private observations do not interrupt a public price period.
  const serve = unsellable === "serve";
  const omit = unsellable === "omit";
  const readable = omit ? "c.api_sellable = 1" : "1";
  const firstUnsellable = !serve
    ? `COALESCE((SELECT NOT (${lowSource("h", serve)}) FROM game_price_snapshot h WHERE h.store = c.store AND h.product_id = c.product_id
         AND h.region = c.region AND h.observed_at = c.first_seen_at), 0)`
    : "0";
  const unsellableHistory = omit
    ? `EXISTS (SELECT 1 FROM game_price_snapshot h WHERE h.store = c.store AND h.product_id = c.product_id
         AND h.region = c.region AND h.api_sellable = 0 AND h.status = 'priced')`
    : serve
      ? "0"
      : "1 - c.api_sellable";
  const histories: D1PreparedStatement[] = [];
  if (windows) {
    const windowStart = now - WINDOWS.months12;
    const history = env.DB.prepare(
      `WITH bounds AS MATERIALIZED (
         SELECT c.product_id, c.region, c.first_seen_at, COALESCE((
           SELECT h.observed_at FROM game_price_snapshot h
           WHERE h.store = ?1 AND h.product_id = c.product_id AND h.region = c.region AND h.observed_at <= ?4
             AND h.api_sellable = 1 AND h.source_route != 'affiliate_feed'
           ORDER BY h.observed_at DESC LIMIT 1 OFFSET ${PERIOD_LOOKBACK - 1}), 0) AS since
         FROM price_current c
         WHERE c.store = ?1 AND ${scope("?2", "?3", "?6")} AND ${readable})
       SELECT b.product_id, b.region, (
         SELECT json_group_array(json_array(observed_at, status, currency, final_minor, sale_ends_at))
         FROM (
           SELECT g.observed_at, g.status, g.currency, g.sale_ends_at,
             CASE WHEN ${eligibleLow("g", serve)} THEN g.final_minor END AS final_minor
           FROM game_price_snapshot g
           WHERE g.store = ?1 AND g.product_id = b.product_id AND g.region = b.region
             AND g.observed_at BETWEEN b.since AND ?5
             AND (g.observed_at = b.first_seen_at OR (${lowSource("g", serve)}))
           ${
             serve
               ? `UNION ALL SELECT p.observed_at, p.status, p.currency, p.sale_ends_at,
             CASE WHEN ${eligibleLow("p", true)} THEN p.final_minor END
           FROM ${unsellablePoints("b")} AND p.observed_at BETWEEN b.since AND ?5`
               : ""
           }
           ORDER BY observed_at DESC LIMIT ${PAIR_HISTORY_LIMIT + 1}
         )
       ) AS points
       FROM bounds b`,
    );
    for (let index = 0; index < productIds.length; index += HISTORY_IDS_PER_STATEMENT) {
      const chunk = productIds.slice(index, index + HISTORY_IDS_PER_STATEMENT);
      histories.push(
        history.bind(
          adapter.store,
          JSON.stringify(chunk),
          regionList,
          windowStart,
          now,
          ...pairsFor(chunk),
        ),
      );
    }
  }
  const singleRegionBatch =
    unsellable === "omit" && !windows && regions.length === 1 && pairs === undefined;
  const currentIds = singleRegionBatch ? [...new Set(productIds)] : productIds;
  const currentScope = singleRegionBatch
    ? "c.product_id = wanted.value AND c.region = ?3"
    : scope("?2", "?3", "?4");
  const statements = [
    env.DB.prepare(
      `SELECT c.product_id, c.region, c.status, c.currency, c.initial_minor, c.final_minor, c.discount_percent,
           c.changed_at, c.sale_ends_at, c.source_route, c.fetch_step, c.api_sellable, c.source_ref,
           ${serve ? `COALESCE(MIN(c.first_seen_at, (SELECT MIN(p.observed_at) FROM ${unsellablePoints("c")})), c.first_seen_at)` : "c.first_seen_at"} AS first_seen_at,
           ${replayFloorSql(serve, windows)} AS low_replay_from, c.low_currency, ${cachedLowSql(serve, windows)} AS cached_low, ${lowBoundsSql("c", serve, windows)} AS bounds,
           ${lastResetSql(serve)} AS reset_at,
           ${
             serve
               ? `(SELECT json_array(p.final_minor, p.observed_at) FROM ${unsellablePoints("c")}
             AND p.currency = c.currency AND ${eligibleLow("p", true)}
             ORDER BY p.final_minor, p.observed_at DESC LIMIT 1)`
               : "NULL"
           } AS unsellable_low,
           ${adapter.productUrlById ? "NULL" : "s.slug"} AS product_slug,
           ${unsellableHistory} AS unsellable_history, ${firstUnsellable} AS first_unsellable
           FROM ${singleRegionBatch ? "json_each(?2) AS wanted CROSS JOIN " : ""}price_current c
           ${adapter.productUrlById ? "" : "LEFT JOIN store_product_slug s ON s.store = c.store AND s.product_id = c.product_id"}
           WHERE c.store = ?1 AND ${currentScope} AND ${readable}
           ${singleRegionBatch ? "" : "ORDER BY c.product_id, c.region"}`,
    ).bind(
      adapter.store,
      JSON.stringify(currentIds),
      singleRegionBatch ? regions[0] : regionList,
      ...pairsFor(productIds),
    ),
    adapter.mode === "batch"
      ? env.DB.prepare(
          `SELECT region, check_key, confirmed, api_sellable FROM price_check
             WHERE store = ?1 AND region IN (SELECT value FROM json_each(?2))
             AND ${bucketChecks(adapter)} AND ${CHECK_READABLE}`,
        ).bind(
          adapter.store,
          regionList,
          JSON.stringify([...new Set(productIds.flatMap((id) => productCheckKeys(adapter, id)))]),
        )
      : env.DB.prepare(
          `SELECT region, check_key, confirmed, api_sellable FROM ${adapter.store === "eshop" ? eshopChecks : "listing_confirmations"}
             WHERE store = ?1 AND region IN (SELECT value FROM json_each(?2)) AND ${CHECK_READABLE}`,
        ).bind(adapter.store, regionList),
    ...histories,
  ];
  return {
    statements,
    parse: ([current, checks, ...histories]) =>
      parseCurrentPrices(adapter, productIds, now, unsellable, windows, current, checks, histories),
  };
}

function parseCurrentPrices(
  adapter: StoreAdapter,
  productIds: readonly string[],
  now: number,
  unsellable: UnsellablePrices,
  windows: boolean,
  current: D1Result,
  checks: D1Result,
  histories: readonly D1Result[],
): Map<string, ProductPrice[]> {
  const historyByPair = new Map<string, HistoryPoint[]>();
  for (const result of histories) {
    for (const row of result.results as PairHistoryRow[]) {
      const points = (JSON.parse(row.points) as HistoryTuple[])
        .sort(([leftAt], [rightAt]) => leftAt - rightAt)
        .map(([observed_at, status, currency, final_minor, sale_ends_at]) => ({
          observed_at,
          sale_ends_at,
          status,
          currency,
          final_minor,
        }));
      historyByPair.set(pairKey(row.product_id, row.region), points);
    }
  }
  const rows = current.results as StoredCurrentRow[];
  // A check of prices we may not resell confirms no public price.
  const unsellablePairs = new Set(
    rows.filter((row) => row.api_sellable === 0).map((row) => pairKey(row.product_id, row.region)),
  );
  const confirmedByPair = new Map<string, number>();
  for (const row of checks.results as {
    region: string;
    check_key: string;
    confirmed: string;
    api_sellable: number | null;
  }[]) {
    const confirmed = parseConfirmed(row.confirmed);
    for (const id of productIds) {
      const at = confirmed[id];
      if (at === undefined || !canConfirmProduct(adapter, row.check_key, id)) {
        continue;
      }
      const key = pairKey(id, row.region);
      if (row.api_sellable === 0 && !unsellablePairs.has(key)) continue;
      confirmedByPair.set(key, Math.max(confirmedByPair.get(key) ?? 0, at));
    }
  }
  const pricesById = new Map<string, ProductPrice[]>();
  for (const row of rows) {
    const key = pairKey(row.product_id, row.region);
    const prices = pricesById.get(row.product_id) ?? [];
    pricesById.set(row.product_id, prices);
    prices.push(
      productPrice(
        adapter,
        row,
        historyByPair.get(key) ?? [],
        confirmedByPair.get(key) ?? 0,
        now,
        unsellable,
        windows,
      ),
    );
  }
  return pricesById;
}

function regionsFor(adapter: StoreAdapter, region: string | null): string[] {
  return region === null ? adapter.regions.map((candidate) => candidate.code) : [region];
}

async function getProductPrices(
  c: PriceContext,
  adapter: StoreAdapter,
  productId: string,
  now: number,
) {
  const region = parseRegion(adapter, c.url);
  return cachedRead(c, ["product-prices", adapter.store, productId, region], now, async () => {
    const prices = (
      await readCurrentPrices(
        { DB: c.db ?? c.env.DB },
        adapter,
        [productId],
        regionsFor(adapter, region),
        now,
        unsellableFor(c),
      )
    ).get(productId);
    if (prices === undefined) {
      throw new HttpError(
        404,
        "not_tracked",
        `No ${adapter.store} prices are tracked for ${productId}`,
      );
    }
    return {
      body: { store: adapter.store, productId, prices },
      expiresAt: earliestPriceExpiry(prices),
    };
  });
}

async function getBatchPrices(c: PriceContext, adapter: StoreAdapter, now: number) {
  const { env, db = env.DB, url } = c;
  for (const name of ["after", "limit"]) {
    if (url.searchParams.has(name)) {
      throw new HttpError(400, "invalid_query", `ids cannot be combined with ${name}`);
    }
  }
  const region = parseRegion(adapter, url);
  const requested = [
    ...new Set(
      url.searchParams
        .getAll("ids")
        .flatMap((value) => value.split(","))
        .map((id) => id.trim())
        .filter((id) => id !== ""),
    ),
  ];
  if (requested.length === 0) {
    throw new HttpError(400, "ids_required", "ids must list at least one product id");
  }
  if (requested.length > BATCH_IDS_MAX) {
    throw new HttpError(
      400,
      "too_many_ids",
      `ids accepts at most ${BATCH_IDS_MAX} distinct product ids`,
    );
  }
  return cachedRead(c, ["batch-prices", adapter.store, region, requested], now, async () => {
    const valid = requested.filter((id) => adapter.productIdPattern.test(id));
    const pricesById =
      valid.length === 0
        ? new Map<string, ProductPrice[]>()
        : await readCurrentPrices(
            { DB: db },
            adapter,
            valid,
            regionsFor(adapter, region),
            now,
            unsellableFor(c),
          );
    const items = requested.map((productId) => {
      const prices = pricesById.get(productId);
      if (prices !== undefined) return { store: adapter.store, productId, prices };
      const error = adapter.productIdPattern.test(productId) ? "not_tracked" : "invalid_product_id";
      return { store: adapter.store, productId, prices: null, error };
    });
    return {
      body: { store: adapter.store, region, items },
      expiresAt: earliestPriceExpiry([...pricesById.values()].flat()),
    };
  });
}

async function getProductHistory(
  { db, url, principal }: RouteContext,
  adapter: StoreAdapter,
  productId: string,
  now: number,
) {
  const region = parseRegion(adapter, url);
  if (region === null) {
    throw new HttpError(400, "region_required", "history needs a region");
  }
  const limit = Number(url.searchParams.get("limit") ?? String(HISTORY_LIMIT));
  if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_LIMIT) {
    throw new HttpError(
      400,
      "invalid_limit",
      `limit must be an integer from 1 to ${HISTORY_LIMIT}`,
    );
  }
  const beforeParam = url.searchParams.get("before");
  const before = beforeParam === null ? Number.MAX_SAFE_INTEGER : Number(beforeParam);
  if (!Number.isSafeInteger(before) || before < 0) {
    throw new HttpError(400, "invalid_before", "before must be an epoch-millisecond integer");
  }
  const days = PLANS[principal.plan].priceHistoryDays;
  const earliest = days === null ? 0 : now - days * DAY_MS;
  const publicRows = (from: string, isPublic: string, order: string) =>
    `SELECT g.*, s.slug AS product_slug FROM ${from}
       LEFT JOIN store_product_slug s ON s.store = g.store AND s.product_id = g.product_id
       WHERE g.store = ?1 AND g.product_id = ?2 AND g.region = ?3 AND g.observed_at >= ?4 AND g.observed_at < ?5
         AND ${isPublic}
       ORDER BY ${order}`;
  const result = await db
    .prepare(
      `${publicRows(
        "game_price_snapshot g",
        "g.api_sellable = 1 AND g.source_route != 'affiliate_feed'",
        "g.observed_at DESC",
      )} LIMIT ?6`,
    )
    .bind(adapter.store, productId, region, earliest, before, limit + 1)
    .all<SnapshotRow>();
  const page = result.results.slice(0, limit);
  const next = result.results.length > limit ? page[limit - 1].observed_at : null;
  // Each page carries the points inside the period its changes cover, so pages never repeat one.
  const pointRows = await db
    .prepare(
      publicRows("price_point g", POINT_PUBLIC, "g.observed_at DESC, g.check_key, g.state_key"),
    )
    .bind(adapter.store, productId, region, next ?? earliest, before)
    .all<PointRow>();
  if (
    result.results.length === 0 &&
    pointRows.results.length === 0 &&
    beforeParam === null &&
    !(await hasPublicHistory(db, adapter.store, productId, region))
  ) {
    throw new HttpError(
      404,
      "not_tracked",
      `No ${adapter.store} prices are tracked for ${productId} in ${region}`,
    );
  }
  // The response changes when its oldest snapshot (the lookahead row included) or point leaves the window.
  const oldest = Math.min(
    result.results.at(-1)?.observed_at ?? Infinity,
    pointRows.results.at(-1)?.observed_at ?? Infinity,
  );
  const observation = (row: SnapshotRow | PointRow) => {
    const price = money(row);
    return {
      observedAt: iso(row.observed_at),
      status: row.status === "priced" && price === null ? "no_price" : row.status,
      price,
      saleEndsAt: iso(row.sale_ends_at),
    };
  };
  return {
    body: {
      store: adapter.store,
      productId,
      region,
      changes: page.map((row) => {
        const { observedAt, ...rest } = observation(row);
        return {
          observedAt,
          fetched_at: observedAt,
          checked_ago_seconds: checkedAgoSeconds(row.observed_at, now),
          ...rest,
          provenance: provenance(adapter, row, observedAt),
        };
      }),
      points: pointRows.results.map((row) => {
        const point = observation(row);
        return {
          ...point,
          conflict: row.conflict === 1,
          provenance: {
            store: adapter.store,
            storeUrl: adapter.productUrl(row.product_id, row.region, row.product_slug),
            route: row.source_route,
            fetchStep: row.fetch_step,
            fetchedAt: point.observedAt,
            apiSellable: row.api_sellable === null ? null : row.api_sellable === 1,
            sourceRef: row.source_ref,
          },
        };
      }),
      next,
    },
    expiresAt: days === null || oldest === Infinity ? undefined : oldest + days * DAY_MS + 1,
  };
}

export function hasPublicHistory(db: D1Reader, store: string, productId: string, region: string) {
  return db
    .prepare(`SELECT 1 AS tracked FROM game_price_snapshot
    WHERE store = ?1 AND product_id = ?2 AND region = ?3 AND api_sellable = 1 AND source_route != 'affiliate_feed' LIMIT 1`)
    .bind(store, productId, region)
    .first<number>("tracked");
}

export function priceHistory(c: RouteContext) {
  const adapter = storeAdapter(c.params.store);
  const productId = productIdFor(adapter, c.params.productId);
  const now = Date.now();
  return cachedRead(
    c,
    [
      "price-history",
      adapter.store,
      productId,
      ...readParams(c.url, ["region", "before", "limit"]),
    ],
    now,
    () => getProductHistory(c, adapter, productId, now),
  );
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
    for (let i = 0; i < ids.length; i += blockSize)
      children.push(confirmationGroup(ids.slice(i, i + blockSize)));
  } else {
    for (const group of groups.values()) children.push(confirmationGroup(group, depth + 1));
  }
  return { prefix, ids: [], children };
}

function confirmationProjection(
  group: ConfirmationGroup,
  sqlText: (value: string) => string,
): string {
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

function listingCheckStatement(
  db: D1Reader,
  store: string,
  region: string,
  group: ConfirmationGroup,
) {
  // Scalar lookups avoid expanding every JSON member into a billable D1 row.
  let projection = confirmationProjection(
    group,
    (value) => "'" + value.replaceAll("'", "''") + "'",
  );
  const paths: string[] = [];
  if (new TextEncoder().encode(projection).byteLength > 90_000) {
    // Bind long IDs together to stay below D1's SQL length and parameter limits.
    projection = confirmationProjection(group, (value) => `(?3 ->> ${paths.push(value) - 1})`);
  }
  return db
    .prepare(`SELECT api_sellable, json(${projection}) AS confirmed FROM (
    SELECT api_sellable, confirmed, instr(confirmed, char(92)) > 0 AS escaped,
      CASE WHEN instr(replace(replace(confirmed, '":' || last_success_at || ',', ''), '":' || last_success_at || '}', ''), ':') = 0
        THEN jsonb(confirmed) ELSE jsonb_patch('{}', confirmed) END AS canonical
    FROM ${store === "eshop" ? eshopChecks : "listing_confirmations"} WHERE store = ?1 AND region = ?2 AND ${CHECK_READABLE} LIMIT -1 OFFSET 0
  )`)
    .bind(store, region, ...(paths.length ? [JSON.stringify(paths)] : []));
}

function collectListingConfirmations(
  value: unknown,
  group: ConfirmationGroup,
  times: Map<string, number>,
  privateCheckRows?: ReadonlyMap<string, number>,
) {
  if (!Array.isArray(value)) return;
  for (const [index, child] of group.children.entries())
    collectListingConfirmations(value[index], child, times, privateCheckRows);
  for (const [index, id] of group.ids.entries()) {
    if (privateCheckRows && privateCheckRows.get(id) !== 0) continue;
    const at: unknown = value[index];
    if (typeof at === "number" && Number.isSafeInteger(at))
      times.set(id, Math.max(times.get(id) ?? 0, at));
  }
}

async function listPrices(c: PriceContext, adapter: StoreAdapter, now: number) {
  const { env, db = env.DB, url } = c;
  const region = parseRegion(adapter, url);
  if (region === null) {
    throw new HttpError(400, "region_required", "listing needs a region");
  }
  const limitParam = url.searchParams.get("limit") ?? "100";
  const limit = Number(limitParam);
  if (!Number.isInteger(limit) || limit < 1 || limit > LIST_LIMIT_MAX) {
    throw new HttpError(
      400,
      "invalid_limit",
      `limit must be an integer from 1 to ${LIST_LIMIT_MAX}`,
    );
  }
  const after = url.searchParams.get("after") ?? "";
  if (after !== "" && !adapter.productIdPattern.test(after)) {
    throw new HttpError(400, "invalid_after", `after must be a ${adapter.store} product id`);
  }
  const page = await db
    .prepare(
      `SELECT product_id FROM price_current c WHERE c.store = ?1 AND c.region = ?2 AND c.product_id > ?3
       AND ${CURRENT_READABLE} ORDER BY c.product_id LIMIT ?4`,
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
           c.discount_percent, c.changed_at, c.sale_ends_at, c.api_sellable, c.source_route, s.slug AS product_slug
           FROM price_current c
           LEFT JOIN store_product_slug s ON s.store = c.store AND s.product_id = c.product_id
           WHERE c.store = ?1 AND c.region = ?2 AND ${CURRENT_READABLE}
           AND c.product_id IN (SELECT value FROM json_each(?3)) ORDER BY c.product_id`,
      )
      .bind(adapter.store, region, idList),
    group === null
      ? db
          .prepare(
            `SELECT check_key, confirmed, api_sellable FROM price_check
             WHERE store = ?1 AND region = ?2
             AND ${bucketChecks(adapter)} AND ${CHECK_READABLE}`,
          )
          .bind(
            adapter.store,
            region,
            JSON.stringify([...new Set(pageIds.flatMap((id) => productCheckKeys(adapter, id)))]),
          )
      : listingCheckStatement(db, adapter.store, region, group),
  ]);
  const listed = rows.results as (DisplayPriceRow &
    Pick<CurrentRow, "product_id" | "product_slug">)[];
  const sellableById = new Map(listed.map((row) => [row.product_id, row.api_sellable]));
  const confirmedById = new Map<string, number>();
  for (const row of checks.results as {
    check_key: string;
    confirmed: string | null;
    api_sellable: number | null;
  }[]) {
    if (group !== null) {
      if (row.confirmed !== null)
        collectListingConfirmations(
          JSON.parse(row.confirmed),
          group,
          confirmedById,
          row.api_sellable === 0 ? sellableById : undefined,
        );
      continue;
    }
    for (const [id, at] of Object.entries(parseConfirmed(row.confirmed))) {
      // A check of prices we may not resell confirms no public price.
      const sellable = sellableById.get(id);
      if (sellable === undefined || (row.api_sellable === 0 && sellable === 1)) continue;
      if (canConfirmProduct(adapter, row.check_key, id)) {
        confirmedById.set(id, Math.max(confirmedById.get(id) ?? 0, at));
      }
    }
  }
  const unsellable = unsellableFor(c);
  let expiresAt = Infinity;
  const items = listed.map((row) => {
    const price = currentPrice(
      adapter.store,
      row,
      confirmedById.get(row.product_id) ?? 0,
      now,
      unsellable,
    );
    expiresAt = Math.min(expiresAt, price[priceExpiry]);
    return {
      productId: row.product_id,
      storeUrl: adapter.productUrl(row.product_id, region, row.product_slug),
      ...price,
    };
  });
  return {
    body: {
      store: adapter.store,
      region,
      items,
      next: items.length === limit ? items[items.length - 1].productId : null,
    },
    expiresAt,
  };
}

async function getStatus({ env, url, requestId }: BaseContext, now: number) {
  if (url.searchParams.get("view") === "stores") return json(await operatorStoreStatus(env, now));
  const days = Number(url.searchParams.get("days") ?? "7");
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    return errorResponse(
      400,
      "invalid_days",
      "days must be an integer from 1 to 90",
      {},
      requestId,
    );
  }
  const since = new Date(now - (days - 1) * DAY_MS).toISOString().slice(0, 10);
  const [daily, health, freshness, canaries] = await env.DB.batch([
    env.DB.prepare(
      `SELECT day, store, SUM(store_calls) AS storeCalls, SUM(products_checked) AS productsChecked,
         SUM(unchanged_bodies) AS unchangedBodies, SUM(not_modified_reads) AS notModifiedReads, SUM(changes) AS changes,
         SUM(MAX(0, stored_changes - changes)) AS uncountedChanges, SUM(rejected) AS rejected,
         SUM(failures) AS failures, SUM(price_rows_written) AS priceRowsWritten,
         SUM(check_rows_written) AS checkRowsWritten,
         SUM(bookkeeping_batches - counter_rows_saved + observation_counter_rows) AS counterRowsWritten,
         SUM(observation_rows_written) AS observationRowsWritten
       FROM price_refresh_day WHERE day >= ?1 GROUP BY day, store ORDER BY day DESC, store`,
    ).bind(since),
    env.DB.prepare(
      "SELECT store, state, consecutive_blocks, blocked_until, last_signal FROM store_health",
    ),
    env.DB.prepare(
      `SELECT store, region, COUNT(*) AS checkUnits, SUM(confirmed_count) AS productsTracked,
         MIN(last_success_at) AS oldestSuccess, MAX(last_success_at) AS newestSuccess,
         SUM(last_error IS NOT NULL) AS checkUnitsWithError
       FROM active_price_check GROUP BY store, region ORDER BY store, region`,
    ),
    env.DB.prepare(
      `SELECT store, runs, passes, streak_runs AS streakRuns, last_run_at AS lastRunAt, last_pass_at AS lastPassAt,
         last_failure AS lastFailure, enabled_at AS gateOpenedAt FROM store_canary ORDER BY store`,
    ),
  ]);
  return json({
    d1RowsWrittenIsEstimate: true,
    days: (daily.results as Record<string, number | string>[]).map(
      ({ observationRowsWritten, ...row }) => ({
        ...row,
        d1RowsWritten:
          Number(row.priceRowsWritten) +
          Number(row.checkRowsWritten) +
          Number(row.counterRowsWritten) +
          Number(observationRowsWritten),
      }),
    ),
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

export const priceHandlers = {
  list: (c: PriceContext) => {
    const adapter = storeAdapter(c.params.store);
    const now = Date.now();
    return c.url.searchParams.has("ids")
      ? getBatchPrices(c, adapter, now)
      : cachedRead(
          c,
          ["price-list", adapter.store, ...readParams(c.url, ["region", "after", "limit"])],
          now,
          () => listPrices(c, adapter, now),
        );
  },
  product: (c: PriceContext) => {
    const adapter = storeAdapter(c.params.store);
    return getProductPrices(c, adapter, productIdFor(adapter, c.params.productId), Date.now());
  },
  history: priceHistory,
  status: (c: BaseContext) => getStatus(c, Date.now()),
};
