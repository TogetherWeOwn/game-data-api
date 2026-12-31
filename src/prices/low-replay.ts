import type { Low } from "./lows";
import { validPriceAmountsSql } from "./money";

export const PERIOD_LOOKBACK = 50;

export const lowSource = (alias: string, serve: boolean) =>
  serve ? "1" : `${alias}.api_sellable = 1 AND ${alias}.source_route != 'affiliate_feed'`;

export const eligibleLow = (alias: string, serve: boolean) =>
  `${alias}.status = 'priced' AND ${lowSource(alias, serve)} AND ${validPriceAmountsSql(alias)}`;

// Limit the raw range before filtering. The first surviving public candidate at
// or after the last row is the minimum of the entire remaining suffix (0027).
// Never skip past a bad candidate. It may have pruned better prices.
// The public index cannot establish an internal feed minimum.
export function replaySql(scope: "current" | "all" | "recent" | "sale", serve = false) {
  const current = scope === "current";
  const pair = current ? "c" : "m";
  const currency = current ? "c.low_currency" : "m.currency";
  const match = (alias: string) =>
    `${alias}.store = ${pair}.store AND ${alias}.product_id = ${pair}.product_id AND ${alias}.region = ${pair}.region`;
  const range = {
    current: "AND h.observed_at <= c.changed_at",
    all: "",
    recent: "AND h.observed_at >= ?3",
    sale: "AND h.observed_at >= e.starts_at AND h.observed_at < e.ends_at",
  }[scope];
  const discount = scope === "sale" ? "AND h.final_minor < h.initial_minor" : "";
  // A currency reset in an unexamined gap could invalidate the entire prefix.
  // The writer resets low_since on a change of currency.
  const covered = current ? "AND last_at >= c.low_since" : "";
  const tail = serve
    ? "NULL"
    : `(
    SELECT json_array(h.observed_at, h.final_minor)
    FROM game_price_snapshot h
    WHERE ${match("h")} AND h.observed_at = (
      SELECT t.observed_at FROM price_history_candidate t
      WHERE ${match("t")} AND t.currency = ${currency} AND t.observed_at >= last_at
      ORDER BY t.observed_at LIMIT 1
    ) AND h.currency = ${currency} AND ${eligibleLow("h", false)} ${range} ${discount}
  )`;
  return `(
    SELECT json_object('points', json(points), 'tail', CASE WHEN n > ${PERIOD_LOOKBACK} ${covered} THEN json(${tail}) END)
    FROM (
      SELECT count(*) n, max(observed_at) last_at,
        json_group_array(json_array(observed_at, currency, amount)) points
      FROM (
        SELECT h.observed_at, h.currency,
          CASE WHEN ${eligibleLow("h", serve)} ${discount} THEN h.final_minor END amount
        FROM game_price_snapshot h
        WHERE ${match("h")} ${range}
        ORDER BY h.observed_at LIMIT ${PERIOD_LOOKBACK + 1}
      )
    )
  )`;
}

export interface Replay {
  points: [number, string | null, number | null][];
  tail: [number, number] | null;
}

// Current lows reset on currency changes and date the latest run. Dedicated
// lows compare all observations of one currency and date the latest tie.
// Undefined means the range is unresolved. Null means it has no eligible price.
export function replayLow(
  { points, tail }: Replay,
  currency: string,
  firstSeen?: number,
): Low | null | undefined {
  const current = firstSeen !== undefined;
  let complete = !current || points[0]?.[0] === firstSeen;
  let low: Low | null = null;
  let previous: number | null = null;
  for (const [at, code, amount] of points) {
    if (current && amount !== null && code !== currency) {
      complete = true;
      low = null;
    }
    const finalMinor = code === currency ? amount : null;
    if (
      finalMinor !== null &&
      (!current || finalMinor !== previous) &&
      (low === null || finalMinor <= low.finalMinor)
    ) {
      low = { finalMinor, at, exact: true };
    }
    previous = finalMinor;
  }
  if (!complete) return undefined;
  if (points.length <= PERIOD_LOOKBACK) return low;
  if (tail === null) return undefined;
  const [at, finalMinor] = tail;
  if (low !== null && (low.finalMinor < finalMinor || at === points.at(-1)?.[0])) return low;
  return { at, finalMinor, exact: false };
}
