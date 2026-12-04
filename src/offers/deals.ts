import { igdbGameUrl } from "../catalog/attribution";
import type { D1Reader } from "../env";
import { HttpError } from "../http";
import { adapterFor } from "../prices/engine";
import { earliestPriceExpiry } from "../prices/read";
import { MAX_MERGE_HOPS } from "../stores/catalog-map";
import { offersFor, offerView, readOffers } from "./game";
import { ALL_REGIONS } from "./stores";

export const DEALS_LIMIT_MAX = 100;
const SORTS = ["discount", "price", "recent"] as const;
type Sort = (typeof SORTS)[number];

/**
 * Per sort: its key column, direction and partial index (migration 0017). Every index entry is a
 * D1 row written on each discounted price change, so only the discount sort (the deal pages' own)
 * has a store-led index; `store=` with the other sorts is a post-filter on the bounded candidates.
 */
const ORDER: Record<Sort, { column: string; desc: boolean; index: string; storeIndex: string | null }> = {
  discount: { column: "discount_percent", desc: true, index: "price_current_deals_discount", storeIndex: "price_current_deals_store_discount" },
  price: { column: "final_minor", desc: false, index: "price_current_deals_price", storeIndex: null },
  recent: { column: "changed_at", desc: true, index: "price_current_deals_recent", storeIndex: null },
};

type Cursor = [sort: Sort, value: number, store: string, productId: string, region: string];

/**
 * Longest `cursor` accepted: a cursor field of CURSOR_FIELD_MAX UTF-16 units is at most 3 KB of
 * UTF-8, so every cursor the route emits (store, product id, region) encodes well under this.
 */
export const CURSOR_MAX_LENGTH = 8_192;
/** Longest product id a deal can carry: candidates past it are never read, so never a cursor. */
const CURSOR_FIELD_MAX = 1_024;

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
    || !cursor.slice(2).every((part) => typeof part === "string" && part.length > 0 && part.length <= CURSOR_FIELD_MAX)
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
  changed_at: number;
  sale_ends_at: number | null;
  store: string;
  product_id: string;
  region: string;
  currency: string;
  final_minor: number;
  discount_percent: number;
  sort_value: number;
}

/**
 * Candidates one page examines: a selective filter the index cannot seek (region, max_price, …)
 * is applied to at most this many rows, and `next` moves past them when too few matched.
 */
export const scanLimit = (limit: number) => Math.min(Math.max(limit * 5, 50), 500);

/**
 * GET /v1/deals — current discounts on resellable offers, keyset paged. Candidates come from a
 * sort's partial index (at most scanLimit(limit) of them), the filters the index cannot seek are
 * applied to those, and the matches go through the same read as GET /v1/prices (freshness, lows,
 * provenance): an offer whose price is stale or has changed since is dropped. So a page can hold
 * fewer than `limit` items, even none; follow `next` until it is null.
 */
export async function listDeals(env: { DB: D1Reader }, url: URL, now: number) {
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
  if (cursor !== null && store !== null && cursor[2] !== store) {
    throw new HttpError(400, "invalid_cursor", "cursor must be a `next` value returned for the same filters");
  }

  const scan = scanLimit(limit);
  const { sql, binds } = dealsQuery({ sort, store, currency, minDiscount, cursor, scan });
  const { results: candidates } = await env.DB.prepare(sql).bind(...binds).all<DealRow>();
  const chosen = candidates
    .filter((row) =>
      (store === null || row.store === store) && (region === null || row.region === region)
      && (currency === null || row.currency === currency)
      && row.discount_percent >= minDiscount && (maxPrice === null || row.final_minor <= maxPrice)
      // A sale past its recorded end is not a current deal.
      && (row.sale_ends_at === null || row.sale_ends_at > now))
    .slice(0, limit);

  const [offers, games] = await Promise.all([
    readOffers(env, chosen.map((row) => ({ store: row.store, productId: row.product_id, region: row.region })), null, now),
    catalogGames(env.DB, chosen),
  ]);
  const items = chosen.flatMap((row) => {
    const price = offersFor(offers, row.store, row.product_id).find((candidate) => candidate.region === row.region);
    // Changed since the page was chosen (another currency, price or order): left out.
    if (price === undefined || price.changedAt !== new Date(row.changed_at).toISOString()) return [];
    // Stale (unconfirmed too long) or no longer discounted at the re-read: not a current deal.
    if (price.status !== "priced" || price.price === null || (price.price.discountPercent ?? 0) <= 0) return [];
    const game = games.get(`${row.store}\u0000${row.product_id}`);
    return [{ gameId: game?.game_id ?? null, igdb_url: igdbGameUrl(game?.igdb_game_url), ...offerView(row.store, row.product_id, price) }];
  });
  // Past the last match on a full page, else past every candidate examined.
  const last = chosen.length === limit ? chosen.at(-1) : candidates.length === scan ? candidates.at(-1) : undefined;
  const saleEnds = chosen.flatMap((row) => (row.sale_ends_at === null ? [] : [row.sale_ends_at]));
  return {
    body: {
      sort,
      items,
      next: last === undefined ? null : encodeCursor([sort, last.sort_value, last.store, last.product_id, last.region]),
    },
    /** Re-read past-due candidates so they can return as soon as a live check confirms them. */
    expiresAt: Math.min(earliestPriceExpiry([...offers.values()].flat()), ...saleEnds),
  };
}

interface DealGame {
  provider: string;
  external_id: string;
  game_id: string;
  igdb_game_url: string | null;
}

/**
 * The catalog game of each chosen store product, keyed `store\0productId`: its mapping, then the
 * game its merge chain ends at (as GET /v1/games/{id}/prices resolves it). Unmapped: absent. One
 * statement (one D1 round trip): each distinct mapped game's merge chain is walked once, as in
 * terminals().
 */
async function catalogGames(db: D1Reader, rows: readonly DealRow[]): Promise<Map<string, DealGame>> {
  if (rows.length === 0) return new Map();
  const { results } = await db.prepare(
    `WITH RECURSIVE
       mapped AS MATERIALIZED (
         SELECT DISTINCT x.provider, x.external_id, x.game_id FROM json_each(?1) AS k
         CROSS JOIN game_external_ids AS x ON x.provider = k.value ->> 0 AND x.external_id = k.value ->> 1),
       chain(start, id, hops) AS (
         SELECT DISTINCT game_id, game_id, 0 FROM mapped
         UNION ALL
         SELECT chain.start, games.merged_into, chain.hops + 1
           FROM chain JOIN games ON games.id = chain.id
           WHERE games.merged_into IS NOT NULL AND chain.hops < ${MAX_MERGE_HOPS}),
       ends AS MATERIALIZED (
         SELECT chain.start, chain.id, games.display_metadata ->> '$.igdb_game_url' AS igdb_game_url
         FROM chain JOIN games ON games.id = chain.id WHERE games.merged_into IS NULL)
     SELECT mapped.provider, mapped.external_id, ends.id AS game_id, ends.igdb_game_url
       FROM mapped JOIN ends ON ends.start = mapped.game_id`,
  ).bind(JSON.stringify(rows.map((row) => [row.store, row.product_id]))).all<DealGame>();
  return new Map(results.map((row) => [`${row.provider}\u0000${row.external_id}`, row] as const));
}

export interface DealsFilter {
  sort: Sort;
  store: string | null;
  currency: string | null;
  minDiscount: number;
  cursor: Cursor | null;
  scan: number;
}

/**
 * The candidate query: only what the sort's index can seek (store with a store-led index, the
 * currency for the price sort, min_discount for the discount sort), so its LIMIT bounds the rows
 * read. Each branch is one seek on a partial index: without a cursor, from the start; with one,
 * the rest of the cursor's tie group (equal sort value, later store/product/region) and then the
 * values after it. A filtered store is an equality, so it leaves the tie key and the ORDER BY
 * (SQLite would sort again otherwise). Literal partial-index terms let SQLite use the indexes.
 */
export function dealsQuery(filter: DealsFilter): { sql: string; binds: (string | number)[] } {
  const { column, desc, index: allStores, storeIndex } = ORDER[filter.sort];
  // The store is an index seek only on a store-led index; otherwise the caller filters candidates.
  const seekStore = filter.store !== null && storeIndex !== null ? filter.store : null;
  const index = seekStore === null ? allStores : storeIndex!;
  const binds: (string | number)[] = [];
  const where = [
    "c.status = 'priced'", "c.api_sellable = 1", "c.discount_percent > 0",
    // Some stores' ids are unbounded slugs; one longer than a cursor field could strand paging.
    `length(c.product_id) <= ${CURSOR_FIELD_MAX}`,
  ];
  const param = (value: string | number) => {
    binds.push(value);
    return `?${binds.length}`;
  };
  if (filter.sort === "discount") where.push(`c.discount_percent >= ${param(filter.minDiscount)}`);
  if (seekStore !== null) where.push(`c.store = ${param(seekStore)}`);
  if (filter.sort === "price" && filter.currency !== null) where.push(`c.currency = ${param(filter.currency)}`);
  const tie = seekStore === null ? ["c.store", "c.product_id", "c.region"] : ["c.product_id", "c.region"];
  const order = `${tie.join(", ")}`;
  const select = (extra: string[], orderBy: string) => `SELECT * FROM (SELECT c.changed_at, c.sale_ends_at, c.store, c.product_id,
       c.region, c.currency, c.final_minor, c.discount_percent, c.${column} AS sort_value
     FROM price_current AS c INDEXED BY ${index}
     WHERE ${[...where, ...extra].join(" AND ")}
     ORDER BY ${orderBy} LIMIT ${filter.scan})`;
  const fullOrder = `c.${column} ${desc ? "DESC" : "ASC"}, ${order}`;
  if (filter.cursor === null) {
    return { sql: select([], fullOrder), binds };
  }
  const [, value, store, productId, region] = filter.cursor;
  const valueParam = param(value);
  const tieValues = seekStore === null ? [store, productId, region] : [productId, region];
  const ties = select([`c.${column} = ${valueParam}`, `(${tie.join(", ")}) > (${tieValues.map(param).join(", ")})`], order);
  const after = select([`c.${column} ${desc ? "<" : ">"} ${valueParam}`], fullOrder);
  const outerTie = tie.map((name) => name.slice(2)).join(", ");
  return {
    sql: `SELECT * FROM (${ties} UNION ALL ${after}) ORDER BY sort_value ${desc ? "DESC" : "ASC"}, ${outerTie} LIMIT ${filter.scan}`,
    binds,
  };
}
