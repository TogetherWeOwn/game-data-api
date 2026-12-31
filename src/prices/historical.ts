import type { D1Reader } from "../env";
import { isGameId } from "../catalog/routes";
import { HttpError, json } from "../http";
import { resolveGames, type Listing } from "../offers/game";
import { ALL_REGIONS, storeName } from "../offers/stores";
import type { RouteContext } from "../routes";
import { adapterFor } from "./engine";
import { WINDOWS } from "./lows";
import {
  eligibleLow,
  lowBounds,
  lowBoundsSql,
  replayLow,
  replaySql,
  type Replay,
} from "./low-replay";
import { currencyExponent, validPriceAmountsSql } from "./money";
import { hasPublicHistory, parseRegion, productIdFor, storeAdapter } from "./read";

interface LowPoint {
  finalMinor: number;
  at: number;
}

interface SaleEvent {
  id: string;
  startsAt: string;
  endsAt: string;
}

interface LowRow {
  store: string;
  product_id: string;
  currency: string;
  slug: string | null;
  bounds: string;
  recent_start: number;
  all_time: string | null;
  recent: string | null;
  carry_minor: number | null;
  carry_at: number | null;
  event_id: string | null;
  event_start: number | null;
  event_end: number | null;
  event_low: string | null;
  event_carry_minor: number | null;
  event_carry_at: number | null;
}

const iso = (at: number) => new Date(at).toISOString();
const point = (finalMinor: number | null, at: number | null): LowPoint | null =>
  finalMinor === null || at === null ? null : { finalMinor, at };

function chooseLow<T extends { finalMinor: number }>(
  left: T | null,
  right: T | null,
  time: (value: T) => number,
): T | null {
  if (left === null) return right;
  if (right === null) return left;
  return right.finalMinor < left.finalMinor ||
    (right.finalMinor === left.finalMinor && time(right) > time(left))
    ? right
    : left;
}

type LowsContext = Pick<RouteContext, "db" | "params" | "url">;

async function requestedEvent(
  c: LowsContext,
  now: number,
  region: string,
  store?: string,
): Promise<string | null> {
  const id = c.url.searchParams.get("event");
  if (id === null) return null;
  const event = await c.db
    .prepare(`SELECT store FROM price_sale_event WHERE id = ?1 AND starts_at <= ?2
    AND cancelled_at IS NULL AND (region IS NULL OR region = ?3)`)
    .bind(id, now, region)
    .first<string>("store");
  if (
    event === null ||
    (store !== undefined && event !== store) ||
    !adapterFor(event)?.regions.some(({ code }) => code === region)
  ) {
    throw new HttpError(404, "sale_event_not_found", "No started sale event matches that ID");
  }
  return id;
}

const boundaryJoin = (alias: string, start: string, discount: boolean) =>
  `LEFT JOIN game_price_snapshot ${alias}
     ON ${alias}.store = m.store AND ${alias}.product_id = m.product_id AND ${alias}.region = m.region
     AND ${alias}.observed_at = (
       SELECT s.observed_at FROM game_price_snapshot s
       WHERE s.store = m.store AND s.product_id = m.product_id AND s.region = m.region AND s.observed_at <= ${start}
       ORDER BY s.observed_at DESC LIMIT 1
     ) AND ${alias}.currency = m.currency AND ${alias}.status = 'priced'
       AND ${validPriceAmountsSql(alias)}
       AND ${alias}.api_sellable = 1 AND ${alias}.source_route != 'affiliate_feed'
       AND (${alias}.sale_ends_at IS NULL OR ${alias}.sale_ends_at > ${start})
       ${discount ? `AND ${alias}.final_minor < ${alias}.initial_minor` : ""}`;

const lowPointSql = (alias: string) =>
  `json_object('finalMinor', ${alias}.final_minor, 'at', ${alias}.observed_at)`;

// A retained minimum has no initial price or discount. Require an eligible
// observation at that time, even when only the current row survives.
// A newer candidate can prune in-window prices. Replay up to the request
// instant if the first surviving candidate is already past it.
const minimumOrReplay = (alias: string, scope: "all" | "recent" | "sale") => `CASE
  WHEN ${alias}.observed_at IS NULL THEN NULL
  WHEN ${scope === "recent" ? "q.observed_at <= ?4 AND " : ""}coalesce((
    SELECT original.currency = m.currency AND original.final_minor = ${alias}.final_minor
      AND ${eligibleLow("original", false)} ${scope === "sale" ? "AND original.final_minor < original.initial_minor" : ""}
    FROM game_price_snapshot original
    WHERE original.store = m.store AND original.product_id = m.product_id AND original.region = m.region
      AND original.observed_at = ${alias}.observed_at
  ), c.changed_at = ${alias}.observed_at AND c.currency = m.currency AND c.final_minor = ${alias}.final_minor
      AND ${eligibleLow("c", false)} ${scope === "sale" ? "AND c.final_minor < c.initial_minor" : ""})
    THEN ${lowPointSql(alias)}
  ELSE ${replaySql(scope)} END`;

const LOWS_SQL = `SELECT m.store, m.product_id, m.currency, u.slug,
    ${lowBoundsSql("m")} AS bounds, ?3 AS recent_start,
    ${minimumOrReplay("m", "all")} AS all_time,
    (SELECT ${minimumOrReplay("q", "recent")} FROM price_history_candidate q
      WHERE q.store = m.store AND q.product_id = m.product_id AND q.region = m.region AND q.currency = m.currency
        AND q.observed_at >= ?3 ORDER BY q.observed_at LIMIT 1) AS recent,
    p.final_minor AS carry_minor, p.observed_at AS carry_at,
    e.id AS event_id, e.starts_at AS event_start, e.ends_at AS event_end,
    ${minimumOrReplay("l", "sale")} AS event_low,
    b.final_minor AS event_carry_minor, b.observed_at AS event_carry_at
  FROM json_each(?1) pair
  CROSS JOIN price_history_minimum m
  LEFT JOIN price_current c ON c.store = m.store AND c.product_id = m.product_id AND c.region = m.region
  LEFT JOIN store_product_slug u ON u.store = m.store AND u.product_id = m.product_id
  LEFT JOIN price_sale_event e ON e.id = COALESCE(?5, (
    SELECT id FROM price_sale_event WHERE store = m.store AND starts_at <= ?4
      AND cancelled_at IS NULL AND (region IS NULL OR region = m.region)
    ORDER BY starts_at DESC, id DESC LIMIT 1
  )) AND e.store = m.store AND e.starts_at <= ?4 AND e.cancelled_at IS NULL AND (e.region IS NULL OR e.region = m.region)
  LEFT JOIN price_history_minimum l
    ON l.store = m.store AND l.product_id = m.product_id AND l.region = m.region AND l.currency = m.currency AND l.scope = e.id
  ${boundaryJoin("p", "?3", false)}
  ${boundaryJoin("b", "e.starts_at", true)}
  WHERE m.store = pair.value ->> 0 AND m.product_id = pair.value ->> 1 AND m.region = ?2 AND m.scope = 'all-time'`;

interface Attribution {
  store: string;
  storeName: string;
  productId: string;
  storeUrl: string;
}

type AttributedLow = Attribution & { finalMinor: number; observedAt: string };
type SaleLow = SaleEvent & { low: AttributedLow | null };

function lowView(row: LowRow, region: string) {
  function parseLow(value: string | null, carry: LowPoint | null = null): LowPoint | null {
    if (value === null) return carry;
    const low = JSON.parse(value) as Replay | LowPoint;
    const result = "points" in low ? replayLow(low, row.currency) : low;
    // A carry-in cannot by itself prove a minimum over an unresolved window.
    return result === undefined ? null : chooseLow(result, carry, (point) => point.at);
  }
  const check = lowBounds(row.bounds);
  const allTime = check(parseLow(row.all_time));
  if (allTime === null) return [];
  const attribution: Attribution = {
    store: row.store,
    storeName: storeName(row.store),
    productId: row.product_id,
    storeUrl: adapterFor(row.store)!.productUrl(row.product_id, region, row.slug),
  };
  const view = (low: LowPoint | null): AttributedLow | null =>
    low === null ? null : { ...attribution, finalMinor: low.finalMinor, observedAt: iso(low.at) };
  const event =
    row.event_id !== null
      ? {
          id: row.event_id,
          startsAt: iso(row.event_start!),
          endsAt: iso(row.event_end!),
          low: view(
            check(
              parseLow(row.event_low, point(row.event_carry_minor, row.event_carry_at)),
              row.event_start!,
              row.event_end!,
              true,
            ),
          ),
        }
      : null;
  return [
    {
      ...attribution,
      currency: row.currency,
      exponent: currencyExponent(row.currency),
      allTime: view(allTime)!,
      days90: view(
        check(parseLow(row.recent, point(row.carry_minor, row.carry_at)), row.recent_start),
      ),
      saleEvent: event,
    },
  ];
}

async function readLows(
  db: D1Reader,
  listings: readonly Listing[],
  region: string,
  now: number,
  event: string | null,
) {
  const pairs = listings.flatMap(({ store, productId }) => {
    const adapter = adapterFor(store);
    return adapter?.productIdPattern.test(productId) &&
      adapter.regions.some(({ code }) => code === region)
      ? [[store, productId]]
      : [];
  });
  if (pairs.length === 0) return [];
  const rows = await db
    .prepare(LOWS_SQL)
    .bind(JSON.stringify(pairs), region, now - WINDOWS.months3, now, event)
    .all<LowRow>();
  return rows.results;
}

const chooseAttributed = (left: AttributedLow | null, right: AttributedLow | null) =>
  chooseLow(left, right, ({ observedAt }) => Date.parse(observedAt));

function summarize(lows: ReturnType<typeof lowView>) {
  const groups = new Map<
    string,
    {
      currency: string;
      exponent: number | null;
      allTime: AttributedLow | null;
      days90: AttributedLow | null;
      events: Map<string, SaleLow>;
    }
  >();
  for (const { currency, exponent, allTime, days90, saleEvent } of lows) {
    const group = groups.get(currency) ?? {
      currency,
      exponent,
      allTime: null,
      days90: null,
      events: new Map<string, SaleLow>(),
    };
    group.allTime = chooseAttributed(group.allTime, allTime);
    group.days90 = chooseAttributed(group.days90, days90);
    if (saleEvent !== null) {
      group.events.set(saleEvent.id, {
        ...saleEvent,
        low: chooseAttributed(group.events.get(saleEvent.id)?.low ?? null, saleEvent.low),
      });
    }
    groups.set(currency, group);
  }
  return [...groups.values()].map(({ events, ...group }) => ({
    ...group,
    saleEvents: [...events.values()],
  }));
}

export async function productHistoricalLows(c: LowsContext): Promise<Response> {
  const adapter = storeAdapter(c.params.store);
  const productId = productIdFor(adapter, c.params.productId);
  const region = parseRegion(adapter, c.url);
  if (region === null) throw new HttpError(400, "region_required", "lows needs a region");
  const now = Date.now();
  const event = await requestedEvent(c, now, region, adapter.store);
  const rows = await readLows(c.db, [{ store: adapter.store, productId }], region, now, event);
  if (rows.length === 0 && !(await hasPublicHistory(c.db, adapter.store, productId, region))) {
    throw new HttpError(
      404,
      "not_tracked",
      `No ${adapter.store} prices are tracked for ${productId} in ${region}`,
    );
  }
  const currencies = rows.flatMap((row) => lowView(row, region));
  return json({ store: adapter.store, productId, region, currencies });
}

export async function gameHistoricalLows(c: LowsContext): Promise<Response> {
  const id = c.params.id.toLowerCase();
  if (!isGameId(id)) throw new HttpError(400, "invalid_game_id", "id must be a catalog game ID");
  const region = c.url.searchParams.get("region");
  if (region === null) throw new HttpError(400, "region_required", "lows needs a region");
  if (!ALL_REGIONS.has(region))
    throw new HttpError(400, "invalid_region", "region is not priced by any store");
  const now = Date.now();
  const event = await requestedEvent(c, now, region);
  const game = (await resolveGames(c.db, [id])).get(id);
  if (game === undefined) throw new HttpError(404, "game_not_found", "Game not found");
  const rows = await readLows(c.db, game.listings, region, now, event);
  const stores = rows.flatMap((row) => lowView(row, region));
  return json({ data: { id: game.id, region, stores, summary: summarize(stores) } });
}
