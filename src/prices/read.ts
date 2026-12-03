import type { WorkerEnv } from "../env";
import { errorResponse, HttpError, json } from "../http";
import type { BaseContext } from "../routes";
import { adapterFor, bucketCheckKey, bucketOf, DAY_MS, STALE_AFTER_MS } from "./engine";
import { computeLows, WINDOWS, type HistoryPoint, type Low } from "./lows";
import { parseConfirmed } from "./refresh";
import { currencyExponent } from "./money";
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

interface StoredCurrentRow extends CurrentRow {
  first_seen_at: number;
  low_currency: string | null;
  low_minor: number | null;
  low_since: number | null;
}

interface SnapshotRow extends CurrentRow {
  observed_at: number;
}

/** Per region, at most this many changes since the 12-month window opened (4 reads a day max). */
const WINDOW_HISTORY_LIMIT = 2_000;
/** Changes before the window start read to trace a low's period back to where it began. */
const PERIOD_LOOKBACK = 50;

/** "Checked" time for a product from its check row's confirmation map. */
function confirmedAtFor(confirmed: string | null | undefined, productId: string): number {
  return parseConfirmed(confirmed)[productId] ?? 0;
}

const iso = (epochMs: number | null): string | null => (epochMs === null ? null : new Date(epochMs).toISOString());

/**
 * Served without an amount: a price nothing has confirmed for STALE_AFTER_MS, and a signal-only
 * store's (GMG's) discount past its stored end, until its product page is read again (the index,
 * which lags, is no evidence of the price after the sale).
 */
function isStale(adapter: StoreAdapter, row: Pick<CurrentRow, "sale_ends_at">, confirmedAt: number, now: number): boolean {
  if (now - confirmedAt > STALE_AFTER_MS) return true;
  return adapter.mode === "listing" && adapter.listingIsSignalOnly === true && row.sale_ends_at !== null && row.sale_ends_at <= now;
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

function provenance(adapter: StoreAdapter, row: CurrentRow, fetchedAt: number) {
  return {
    store: adapter.store,
    storeUrl: adapter.productUrl(row.product_id, row.region, row.product_slug),
    route: row.source_route,
    fetchStep: row.fetch_step,
    fetchedAt: iso(fetchedAt),
    apiSellable: row.api_sellable === 1,
    sourceRef: row.source_ref,
  };
}

// `sinceExact: false` means the low has held since `since` or earlier (beyond the read's lookback).
const lowJson = (low: Low | null) =>
  low === null ? null : { finalMinor: low.finalMinor, since: iso(low.at), sinceExact: low.exact };

function parseRegion(adapter: StoreAdapter, url: URL): string | null | Response {
  const region = url.searchParams.get("region");
  if (region === null) {
    return null;
  }
  if (!adapter.regions.some((candidate) => candidate.code === region)) {
    return errorResponse(400, "invalid_region", `region must be one of ${adapter.regions.map((r) => r.code).join(", ")}`);
  }
  return region;
}

/** GET /v1/prices/{store}/{productId}[?region=] — current price, freshness, lows, provenance. */
async function getProductPrices(env: WorkerEnv, adapter: StoreAdapter, productId: string, url: URL, now: number) {
  const region = parseRegion(adapter, url);
  if (region instanceof Response) {
    return region;
  }
  const regions = region === null ? adapter.regions.map((candidate) => candidate.code) : [region];
  // Windowed lows need the changes since the 12-month start plus up to PERIOD_LOOKBACK before it
  // (the point in effect and how long its price had run): one primary-key range per region.
  // All-time low and first-seen live on the current row.
  const windowStart = now - WINDOWS.months12;
  const history = env.DB.prepare(
    `SELECT observed_at, status, currency, final_minor FROM game_price_snapshot
     WHERE store = ?1 AND product_id = ?2 AND region = ?3
       AND observed_at >= COALESCE((
         SELECT observed_at FROM game_price_snapshot
         WHERE store = ?1 AND product_id = ?2 AND region = ?3 AND observed_at <= ?4
         ORDER BY observed_at DESC LIMIT 1 OFFSET ${PERIOD_LOOKBACK - 1}), 0)
     ORDER BY observed_at LIMIT ${WINDOW_HISTORY_LIMIT + PERIOD_LOOKBACK}`,
  );
  const results = await env.DB.batch([
    env.DB
      .prepare(
        `SELECT c.*, s.slug AS product_slug FROM price_current c
           LEFT JOIN store_product_slug s ON s.store = c.store AND s.product_id = c.product_id
           WHERE c.store = ?1 AND c.product_id = ?2
           AND c.region IN (SELECT value FROM json_each(?3)) ORDER BY c.region`,
      )
      .bind(adapter.store, productId, JSON.stringify(regions)),
    // A batch store confirms a product only in its hash bucket's row; a listing store in whichever
    // page row last listed it, so every row of the store is consulted and the latest time wins.
    // A batch store with HOT sweeps also confirms products on its HOT listing pages.
    adapter.mode === "batch"
      ? env.DB
          .prepare(
            `SELECT region, confirmed FROM price_check WHERE store = ?1
             AND (check_key = ?2 OR (?3 = 1 AND check_key NOT LIKE 'bucket:%'))`,
          )
          .bind(adapter.store, bucketCheckKey(bucketOf(productId)), adapter.hotListingPlan === undefined ? 0 : 1)
      : env.DB.prepare("SELECT region, confirmed FROM price_check WHERE store = ?1").bind(adapter.store),
    ...regions.map((code) => history.bind(adapter.store, productId, code, windowStart)),
  ]);
  const [current, checks, ...histories] = results;
  const rows = current.results as unknown as StoredCurrentRow[];
  if (rows.length === 0) {
    return errorResponse(404, "not_tracked", `No ${adapter.store} prices are tracked for ${productId}`);
  }
  const historyByRegion = new Map(
    regions.map((code, index) => [code, histories[index].results as unknown as HistoryPoint[]]),
  );
  const confirmedByRegion = new Map<string, number>();
  for (const row of checks.results as unknown as { region: string; confirmed: string }[]) {
    const at = confirmedAtFor(row.confirmed, productId);
    confirmedByRegion.set(row.region, Math.max(confirmedByRegion.get(row.region) ?? 0, at));
  }

  const prices = rows.map((row) => {
    // Checked by the last read that validated this product, or at least by its own change.
    const confirmedAt = Math.max(confirmedByRegion.get(row.region) ?? 0, row.changed_at);
    const stale = isStale(adapter, row, confirmedAt, now);
    const history = historyByRegion.get(row.region) ?? [];
    // The slice is the whole history when it starts at the product's first observation.
    const lows =
      row.currency === null
        ? null
        : computeLows(history, row.currency, now, history.length > 0 && history[0].observed_at === row.first_seen_at);
    return {
      region: row.region,
      status: stale ? "stale" : row.status,
      price: stale ? null : money(row),
      changedAt: iso(row.changed_at),
      checkedAt: iso(confirmedAt),
      lows:
        lows === null
          ? null
          : {
              currency: row.currency,
              trackedSince: iso(row.first_seen_at),
              allTime:
                row.low_currency === row.currency && row.low_minor !== null && row.low_since !== null
                  ? lowJson({ finalMinor: row.low_minor, at: row.low_since, exact: true })
                  : null,
              months12: lowJson(lows.months12),
              months3: lowJson(lows.months3),
            },
      provenance: provenance(adapter, row, row.changed_at),
    };
  });
  return json({ store: adapter.store, productId, prices });
}

/**
 * GET /v1/prices/{store}/{productId}/history?region=&before=&limit= — recorded changes, newest
 * first, keyset paged: pass the returned `next` (epoch ms) as `before` for older changes.
 */
async function getProductHistory(env: WorkerEnv, adapter: StoreAdapter, productId: string, url: URL) {
  const region = parseRegion(adapter, url);
  if (region instanceof Response) {
    return region;
  }
  if (region === null) {
    return errorResponse(400, "region_required", "history needs a region");
  }
  const limit = Number(url.searchParams.get("limit") ?? String(HISTORY_LIMIT));
  if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_LIMIT) {
    return errorResponse(400, "invalid_limit", `limit must be an integer from 1 to ${HISTORY_LIMIT}`);
  }
  const beforeParam = url.searchParams.get("before");
  const before = beforeParam === null ? Number.MAX_SAFE_INTEGER : Number(beforeParam);
  if (!Number.isSafeInteger(before) || before < 0) {
    return errorResponse(400, "invalid_before", "before must be an epoch-millisecond integer");
  }
  const result = await env.DB
    .prepare(
      `SELECT g.*, s.slug AS product_slug FROM game_price_snapshot g
       LEFT JOIN store_product_slug s ON s.store = g.store AND s.product_id = g.product_id
       WHERE g.store = ?1 AND g.product_id = ?2 AND g.region = ?3 AND g.observed_at < ?4
       ORDER BY g.observed_at DESC LIMIT ?5`,
    )
    .bind(adapter.store, productId, region, before, limit)
    .all<SnapshotRow>();
  if (result.results.length === 0 && beforeParam === null) {
    return errorResponse(404, "not_tracked", `No ${adapter.store} prices are tracked for ${productId} in ${region}`);
  }
  return json({
    store: adapter.store,
    productId,
    region,
    changes: result.results.map((row) => ({
      observedAt: iso(row.observed_at),
      status: row.status,
      price: money(row),
      provenance: provenance(adapter, row, row.observed_at),
    })),
    next: result.results.length === limit ? result.results[result.results.length - 1].observed_at : null,
  });
}

/** GET /v1/prices/{store}?region=&after=&limit= — current prices in product-id order (keyset paged). */
async function listPrices(env: WorkerEnv, adapter: StoreAdapter, url: URL, now: number) {
  const region = parseRegion(adapter, url);
  if (region instanceof Response) {
    return region;
  }
  if (region === null) {
    return errorResponse(400, "region_required", "listing needs a region");
  }
  const limitParam = url.searchParams.get("limit") ?? "100";
  const limit = Number(limitParam);
  if (!Number.isInteger(limit) || limit < 1 || limit > LIST_LIMIT_MAX) {
    return errorResponse(400, "invalid_limit", `limit must be an integer from 1 to ${LIST_LIMIT_MAX}`);
  }
  const after = url.searchParams.get("after") ?? "";
  if (after !== "" && !adapter.productIdPattern.test(after)) {
    return errorResponse(400, "invalid_after", `after must be a ${adapter.store} product id`);
  }
  // Page ids first; then the page's current rows and the check rows that confirm them are read
  // in one D1 batch (one snapshot), so a refresh committing in between cannot pair an old price
  // with a newer confirmation. A batch store needs only its page's buckets; a listing store's
  // products can sit in any page row, so it reads them all.
  const page = await env.DB
    .prepare(
      `SELECT product_id FROM price_current WHERE store = ?1 AND region = ?2 AND product_id > ?3
       ORDER BY product_id LIMIT ?4`,
    )
    .bind(adapter.store, region, after, limit)
    .all<{ product_id: string }>();
  const pageIds = page.results.map((row) => row.product_id);
  const pageBuckets = [...new Set(pageIds.map((id) => bucketCheckKey(bucketOf(id))))];
  const [rows, checks] = await env.DB.batch([
    env.DB
      .prepare(
        `SELECT c.*, s.slug AS product_slug FROM price_current c
           LEFT JOIN store_product_slug s ON s.store = c.store AND s.product_id = c.product_id
           WHERE c.store = ?1 AND c.region = ?2
           AND c.product_id IN (SELECT value FROM json_each(?3)) ORDER BY c.product_id`,
      )
      .bind(adapter.store, region, JSON.stringify(pageIds)),
    adapter.mode === "batch"
      ? env.DB
          .prepare(
            // A batch store with HOT sweeps also confirms products on its HOT listing pages.
            `SELECT check_key, confirmed FROM price_check
             WHERE store = ?1 AND region = ?2
             AND (check_key IN (SELECT value FROM json_each(?3)) OR (?4 = 1 AND check_key NOT LIKE 'bucket:%'))`,
          )
          .bind(adapter.store, region, JSON.stringify(pageBuckets), adapter.hotListingPlan === undefined ? 0 : 1)
      : env.DB.prepare("SELECT check_key, confirmed FROM price_check WHERE store = ?1 AND region = ?2").bind(
          adapter.store,
          region,
        ),
  ]);
  // Latest confirmation per product across the region's check rows (bucket or listing page).
  const confirmedById = new Map<string, number>();
  for (const row of checks.results as unknown as { confirmed: string }[]) {
    for (const [id, at] of Object.entries(parseConfirmed(row.confirmed))) {
      confirmedById.set(id, Math.max(confirmedById.get(id) ?? 0, at));
    }
  }
  const items = (rows.results as unknown as CurrentRow[]).map((row) => {
    const confirmed = confirmedById.get(row.product_id) ?? 0;
    const confirmedAt = Math.max(confirmed, row.changed_at);
    const stale = isStale(adapter, row, confirmedAt, now);
    return {
      productId: row.product_id,
      storeUrl: adapter.productUrl(row.product_id, row.region, row.product_slug),
      status: stale ? "stale" : row.status,
      price: stale ? null : money(row),
      changedAt: iso(row.changed_at),
      checkedAt: iso(confirmedAt),
    };
  });
  return json({
    store: adapter.store,
    region,
    items,
    next: items.length === limit ? items[items.length - 1].productId : null,
  });
}

/** GET /v1/prices/status?days= — refresh volume, D1 writes and route health per store and day. */
async function getStatus(env: WorkerEnv, url: URL, now: number) {
  const days = Number(url.searchParams.get("days") ?? "7");
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    return errorResponse(400, "invalid_days", "days must be an integer from 1 to 90");
  }
  const since = new Date(now - (days - 1) * DAY_MS).toISOString().slice(0, 10);
  const [daily, health, freshness] = await env.DB.batch([
    env.DB.prepare(
      `SELECT day, store, SUM(store_calls) AS storeCalls, SUM(products_checked) AS productsChecked,
         SUM(unchanged_bodies) AS unchangedBodies, SUM(changes) AS changes, SUM(rejected) AS rejected,
         SUM(failures) AS failures, SUM(price_rows_written) AS priceRowsWritten,
         SUM(check_rows_written) AS checkRowsWritten, SUM(bookkeeping_batches) AS counterRowsWritten
       FROM price_refresh_day WHERE day >= ?1 GROUP BY day, store ORDER BY day DESC, store`,
    ).bind(since),
    env.DB.prepare("SELECT store, state, consecutive_blocks, blocked_until, last_signal FROM store_health"),
    env.DB.prepare(
      `SELECT store, region, COUNT(*) AS checkUnits, SUM(confirmed_count) AS productsTracked,
         MIN(last_success_at) AS oldestSuccess, MAX(last_success_at) AS newestSuccess,
         SUM(last_error IS NOT NULL) AS checkUnitsWithError
       FROM price_check GROUP BY store, region ORDER BY store, region`,
    ),
  ]);
  return json({
    // Price and check rows are what D1 reported per statement, plus one counter-row write per batch.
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
  });
}

function storeAdapter(store: string | undefined): StoreAdapter {
  const adapter = store === undefined ? null : adapterFor(store);
  if (adapter === null) {
    throw new HttpError(404, "unknown_store", `Unknown store ${store}`);
  }
  return adapter;
}

function productIdFor(adapter: StoreAdapter, productId: string | undefined): string {
  if (productId === undefined || !adapter.productIdPattern.test(productId)) {
    throw new HttpError(400, "invalid_product_id", `Invalid ${adapter.store} product id`);
  }
  return productId;
}

/** Handlers for the price routes registered in src/api.ts (auth, limits and metering live there). */
export const priceHandlers = {
  /** GET /v1/prices/:store */
  list: (c: BaseContext) => listPrices(c.env, storeAdapter(c.params.store), c.url, Date.now()),
  /** GET /v1/prices/:store/:productId */
  product: (c: BaseContext) => {
    const adapter = storeAdapter(c.params.store);
    return getProductPrices(c.env, adapter, productIdFor(adapter, c.params.productId), c.url, Date.now());
  },
  /** GET /v1/prices/:store/:productId/history */
  history: (c: BaseContext) => {
    const adapter = storeAdapter(c.params.store);
    return getProductHistory(c.env, adapter, productIdFor(adapter, c.params.productId), c.url);
  },
  /** GET /v1/prices/status (operator) */
  status: (c: BaseContext) => getStatus(c.env, c.url, Date.now()),
};
