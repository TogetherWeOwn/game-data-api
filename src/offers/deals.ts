import type { WorkerEnv } from "../env";
import { HttpError } from "../http";
import { adapterFor } from "../prices/engine";
import { offersFor, offerView, readOffers } from "./game";
import { ALL_REGIONS } from "./stores";

export const DEALS_LIMIT_MAX = 100;
const SORTS = ["discount", "price", "recent"] as const;
type Sort = (typeof SORTS)[number];

/** Per sort: its key column, direction and partial index (migration 0016). */
const ORDER: Record<Sort, { column: string; desc: boolean; index: string }> = {
  discount: { column: "discount_percent", desc: true, index: "price_current_deals_discount" },
  price: { column: "final_minor", desc: false, index: "price_current_deals_price" },
  recent: { column: "changed_at", desc: true, index: "price_current_deals_recent" },
};

type Cursor = [sort: Sort, value: number, store: string, productId: string, region: string];

/** Longest `cursor` accepted: far above any real one, so decoding stays cheap. */
const CURSOR_MAX_LENGTH = 1_024;

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** UTF-8 before base64, so product ids outside Latin-1 (Gamesporium handles) encode. */
function encodeCursor(cursor: Cursor): string {
  return base64url(new TextEncoder().encode(JSON.stringify(cursor)));
}

function decodeCursor(value: string, sort: Sort): Cursor {
  let cursor: unknown = null;
  if (value.length <= CURSOR_MAX_LENGTH && /^[\w-]+$/.test(value)) {
    try {
      const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
      cursor = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0))));
    } catch {
      cursor = null;
    }
  }
  if (
    !Array.isArray(cursor) || cursor.length !== 5 || cursor[0] !== sort || !Number.isSafeInteger(cursor[1]) || cursor[1] < 0
    || !cursor.slice(2).every((part) => typeof part === "string" && part.length > 0 && part.length <= 256)
  ) {
    throw new HttpError(400, "invalid_cursor", "cursor must be a `next` value returned for the same sort");
  }
  return cursor as Cursor;
}

function integerParam(url: URL, name: string, min: number, max: number): number | null {
  const value = url.searchParams.get(name);
  if (value === null) return null;
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < min || number > max) {
    throw new HttpError(400, `invalid_${name}`, `${name} must be an integer from ${min} to ${max}`);
  }
  return number;
}

interface DealRow {
  store: string;
  product_id: string;
  region: string;
  sort_value: number;
  game_id: string | null;
}

/**
 * GET /v1/deals — current discounts on resellable offers, keyset paged. Rows come from a sort's
 * partial index, then go through the same read as GET /v1/prices (freshness, lows, provenance):
 * an offer whose price is stale or has changed since is dropped, so a page can hold fewer than
 * `limit` items; follow `next` until it is null.
 */
export async function listDeals(env: WorkerEnv, url: URL, now: number) {
  const store = url.searchParams.get("store");
  if (store !== null && adapterFor(store) === null) throw new HttpError(400, "invalid_store", "store must be a price store id");
  const region = url.searchParams.get("region");
  if (region !== null && !ALL_REGIONS.has(region)) throw new HttpError(400, "invalid_region", "region is not priced by any store");
  const currency = url.searchParams.get("currency");
  if (currency !== null && !/^[A-Z]{3}$/.test(currency)) throw new HttpError(400, "invalid_currency", "currency must be an ISO 4217 code");
  const sortParam = url.searchParams.get("sort") ?? "discount";
  if (!SORTS.includes(sortParam as Sort)) throw new HttpError(400, "invalid_sort", `sort must be one of ${SORTS.join(", ")}`);
  const sort = sortParam as Sort;
  const minDiscount = integerParam(url, "min_discount", 1, 100) ?? 1;
  const maxPrice = integerParam(url, "max_price", 0, Number.MAX_SAFE_INTEGER);
  if ((maxPrice !== null || sort === "price") && currency === null) {
    throw new HttpError(400, "currency_required", "max_price and sort=price need a currency");
  }
  const limit = integerParam(url, "limit", 1, DEALS_LIMIT_MAX) ?? 50;
  const cursorParam = url.searchParams.get("cursor");
  const cursor = cursorParam === null ? null : decodeCursor(cursorParam, sort);

  const { column, desc, index } = ORDER[sort];
  const where = ["c.status = 'priced'", "c.api_sellable = 1", "c.discount_percent > 0", "c.discount_percent >= ?1"];
  const binds: (string | number)[] = [minDiscount];
  const bind = (sql: string, ...values: (string | number)[]) => {
    where.push(sql.replace(/\?(\d)/g, (_, n: string) => `?${binds.length + Number(n)}`));
    binds.push(...values);
  };
  if (store !== null) bind("c.store = ?1", store);
  if (region !== null) bind("c.region = ?1", region);
  if (currency !== null) bind("c.currency = ?1", currency);
  if (maxPrice !== null) bind("c.final_minor <= ?1", maxPrice);
  if (cursor !== null) {
    // The bound on the sort column alone is what lets SQLite seek into the index; the
    // disjunction then drops the rows of the cursor's own value that were already served.
    bind(
      `c.${column} ${desc ? "<=" : ">="} ?1 AND (c.${column} ${desc ? "<" : ">"} ?1 OR (c.store, c.product_id, c.region) > (?2, ?3, ?4))`,
      ...cursor.slice(1),
    );
  }
  const { results } = await env.DB.prepare(
    `SELECT c.store, c.product_id, c.region, c.${column} AS sort_value,
       (SELECT coalesce(g.merged_into, g.id) FROM game_external_ids AS x JOIN games AS g ON g.id = x.game_id
        WHERE x.provider = c.store AND x.external_id = c.product_id) AS game_id
     FROM price_current AS c INDEXED BY ${index}
     WHERE ${where.join(" AND ")}
     ORDER BY c.${column} ${desc ? "DESC" : "ASC"}, c.store, c.product_id, c.region
     LIMIT ${limit}`,
  ).bind(...binds).all<DealRow>();

  const offers = await readOffers(env, results.map((row) => ({ store: row.store, productId: row.product_id, region: row.region })), null, now);
  const items = results.flatMap((row) => {
    const price = offersFor(offers, row.store, row.product_id).find((candidate) => candidate.region === row.region);
    const discount = price?.status === "priced" ? price.price?.discountPercent ?? 0 : 0;
    if (price === undefined || discount < minDiscount || (maxPrice !== null && (price.price?.finalMinor ?? Infinity) > maxPrice)) return [];
    return [{ gameId: row.game_id, ...offerView(row.store, row.product_id, price) }];
  });
  const last = results.at(-1);
  return {
    sort,
    items,
    next: results.length === limit && last ? encodeCursor([sort, last.sort_value, last.store, last.product_id, last.region]) : null,
  };
}
