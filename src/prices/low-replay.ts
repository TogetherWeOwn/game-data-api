import type { Low } from "./lows";
import { validStoredAmountsSql } from "./money";

export const PERIOD_LOOKBACK = 50;

export const lowSource = (alias: string, serve: boolean) =>
  serve ? "1" : `${alias}.api_sellable = 1 AND ${alias}.source_route != 'affiliate_feed'`;

export const eligibleLow = (alias: string, serve: boolean) =>
  `${alias}.status = 'priced' AND ${lowSource(alias, serve)} AND ${validStoredAmountsSql(alias)}`;

// Limit the raw range before filtering. The first surviving public candidate after
// the last examined row is the minimum of the entire remaining suffix (0027).
// Never skip past a bad candidate. It may have pruned better prices.
// The public index cannot establish an internal feed minimum.
export function replaySql(scope: "current" | "all" | "recent" | "sale", serve = false) {
  const current = scope === "current";
  const pair = current ? "c" : "m";
  const currency = current ? "c.low_currency" : "m.currency";
  const match = (alias: string) =>
    `${alias}.store = ${pair}.store AND ${alias}.product_id = ${pair}.product_id AND ${alias}.region = ${pair}.region`;
  const alias = { current: "c", all: "m", recent: "q", sale: "l" }[scope];
  const source = current ? "c.low_since" : `${alias}.observed_at`;
  const minimum = current ? "c.low_minor" : `${alias}.final_minor`;
  // A missing source may have been valid. Even a disproven latest tie
  // cannot rule out an earlier valid minimum in a pruned prefix.
  const pruned = scope === "all" ? "OR c.first_seen_at < coalesce(first_at, c.changed_at)" : "";
  const missing = `CASE WHEN (c.changed_at IS NOT ${source} AND NOT EXISTS (
    SELECT 1 FROM game_price_snapshot s WHERE ${match("s")} AND s.observed_at = ${source}
  )) ${pruned} THEN ${minimum} END`;
  const range = (at: string) =>
    ({
      current: `AND ${at} <= c.changed_at`,
      all: "",
      recent: `AND ${at} BETWEEN ?3 AND ?4`,
      sale: `AND ${at} >= e.starts_at AND ${at} < e.ends_at`,
    })[scope];
  const eligible = (alias: string) => `${eligibleLow(alias, serve)}
    ${scope === "sale" ? `AND ${alias}.final_minor < ${alias}.initial_minor` : ""}`;
  const latest = `c.currency = ${currency} AND ${eligible("c")} ${range("c.changed_at")}`;
  // A currency reset in an unexamined gap could invalidate the entire prefix.
  // The writer resets low_since on a change of currency.
  const covered = current ? "AND last_at >= c.low_since" : "";
  const tail = serve
    ? "NULL"
    : `(
    SELECT CASE WHEN coalesce(
      h.final_minor = t.final_minor AND h.currency = t.currency AND ${eligible("h")},
      t.observed_at = c.changed_at AND t.final_minor = c.final_minor AND ${latest}
    ) ${range("t.observed_at")} THEN json_array(t.observed_at, t.final_minor) END
    FROM price_history_candidate t
    LEFT JOIN game_price_snapshot h ON ${match("h")} AND h.observed_at = t.observed_at
    WHERE ${match("t")} AND t.currency = ${currency} AND t.observed_at > last_at
    ORDER BY t.observed_at LIMIT 1
  )`;
  return `(
    SELECT json_object('points', json(points), 'missing', ${missing},
      'latest', CASE WHEN (last_at IS NULL OR c.changed_at > last_at) AND ${latest}
        THEN json_array(c.changed_at, c.currency, c.final_minor) END,
      'nextAt', CASE WHEN n > ${PERIOD_LOOKBACK} THEN (
        SELECT h.observed_at FROM game_price_snapshot h
        WHERE ${match("h")} AND h.observed_at > last_at ${range("h.observed_at")}
        ORDER BY h.observed_at LIMIT 1
      ) END, 'tail', CASE WHEN n > ${PERIOD_LOOKBACK} ${covered} THEN json(${tail}) END)
    FROM (
      SELECT count(*) n, min(observed_at) first_at, max(observed_at) last_at,
        json_group_array(json_array(observed_at, currency, amount)) points
      FROM (
        SELECT h.observed_at, h.currency,
          CASE WHEN ${eligible("h")} THEN h.final_minor END amount
        FROM game_price_snapshot h
        WHERE ${match("h")} ${range("h.observed_at")}
        ${
          current && serve
            ? `UNION ALL
        SELECT p.observed_at, p.currency, CASE WHEN ${eligible("p")} THEN p.final_minor END
        FROM price_point p
        WHERE ${match("p")} AND p.check_key = '' AND (p.api_sellable = 0 OR p.source_route = 'affiliate_feed')
          AND p.observed_at <= c.changed_at`
            : ""
        }
        ORDER BY observed_at LIMIT ${PERIOD_LOOKBACK + 1}
      )
    )
  )`;
}

export interface Replay {
  points: [number, string | null, number | null][];
  missing: number | null;
  latest: [number, string, number] | null;
  nextAt: number | null;
  tail: [number, number] | null;
}

// Current lows reset on currency changes and date the latest run. Dedicated
// lows compare all observations of one currency and date the latest tie.
// Undefined means the range is unresolved. Null means it has no eligible price.
export function replayLow(
  { points, tail, missing, latest, nextAt }: Replay,
  currency: string,
  firstSeen?: number,
): Low | null | undefined {
  const current = firstSeen !== undefined;
  if (nextAt === null && latest !== null) points.push(latest);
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
  if (nextAt !== null && tail !== null && (low === null || tail[1] <= low.finalMinor)) {
    // Only an adjacent candidate can prove a break or continue the last run.
    if (!current || tail[0] !== nextAt || previous !== tail[1]) {
      low = { at: tail[0], finalMinor: tail[1], exact: tail[0] === nextAt };
    }
  }
  if (missing !== null) {
    return low?.finalMinor === missing ? { ...low, exact: false } : undefined;
  }
  if (!complete || (nextAt !== null && tail === null)) return undefined;
  return low;
}

// Leave room for the replay and reset lookups in the 100-product read budget.
const AMOUNT_LOOKBACK = 4;

export const foreignGapsSql = (match: string, currency: string) =>
  ["<", ">"]
    .map(
      (op) => `SELECT * FROM price_history_gap INDEXED BY price_gap_amount
      WHERE ${match} AND currency ${op} ${currency}`,
    )
    .join(" UNION ALL ");

// A deletion can be invisible in both the replay prefix and the candidate
// index. Bound the raw gaps before checking eligibility, just as for replay.
// A price in effect at a window boundary can also constrain that window.
export function lowBoundsSql(pair: "c" | "m", serve = false, windows = true) {
  const currency = pair === "c" ? "coalesce(c.currency, c.low_currency)" : "m.currency";
  const match = `store = ${pair}.store AND product_id = ${pair}.product_id AND region = ${pair}.region`;
  // Without windows we only need gaps that can beat or tie the retained low.
  // Seek both sides of the currency index separately. A second foreign
  // gap signals incomplete reset evidence, regardless of eligibility.
  const foreign = foreignGapsSql(match, currency);
  const recent = `SELECT *, NULL AS ceiling FROM price_history_gap
    WHERE ${match} ORDER BY observed_at DESC LIMIT ${PERIOD_LOOKBACK + 1}`;
  const cheapest = `SELECT *, final_minor AS ceiling FROM price_history_gap INDEXED BY price_gap_amount
    WHERE ${match} AND currency = ${currency}
    ORDER BY final_minor LIMIT ${AMOUNT_LOOKBACK}`;
  const limited = `SELECT * FROM (${cheapest})
    UNION ALL SELECT *, NULL AS ceiling FROM (${foreign} LIMIT 2)`;
  const bounds = (gaps: string) => `(
    SELECT json_group_array(json_array(observed_at, amount, discounted, next_at, sale_ends_at, reset, ceiling))
    FROM (
      SELECT g.observed_at, CASE WHEN g.currency = ${currency} AND ${lowSource("g", serve)}
        AND ${validStoredAmountsSql("g")} THEN g.final_minor END amount,
        g.final_minor < g.initial_minor discounted, CASE WHEN g.currency = ${currency} THEN (
          SELECT s.observed_at FROM game_price_snapshot s
          WHERE s.store = g.store AND s.product_id = g.product_id AND s.region = g.region
            AND s.observed_at > g.observed_at ORDER BY s.observed_at LIMIT 1
        ) END next_at, g.sale_ends_at,
        CASE WHEN g.currency != ${currency} THEN ${lowSource("g", serve)} AND ${validStoredAmountsSql("g")} END AS reset,
        g.ceiling
      FROM (${gaps}) g
      UNION ALL
      SELECT c.changed_at, c.final_minor, c.final_minor < c.initial_minor, NULL, c.sale_ends_at, NULL, NULL
      WHERE c.currency = ${currency} AND ${eligibleLow("c", serve)} AND EXISTS (
        SELECT 1 FROM game_price_snapshot h
        WHERE h.store = c.store AND h.product_id = c.product_id AND h.region = c.region
          AND h.observed_at = c.changed_at AND (h.currency IS NOT c.currency
            OR h.final_minor IS NOT c.final_minor OR NOT (${eligibleLow("h", serve)}))
      )
    )
  )`;
  return bounds(windows ? recent : limited);
}

type Bound = [
  at: number,
  amount: number | null,
  discounted: number,
  next: number | null,
  expiry: number | null,
  reset: number | null,
  ceiling: number | null,
];

// Neither a gap nor a contradictory current row proves a replacement low.
// They can rule out a higher result even on the cached and full-history paths.
export function lowBounds(value: string, windows = true) {
  const gaps = JSON.parse(value) as Bound[];
  const overflow = windows
    ? gaps.length > PERIOD_LOOKBACK
    : gaps.filter((g) => g[5] !== null).length > 1;
  // The last raw amount bounds every unexamined gap, even if the row
  // itself is ineligible. An unseen tie could extend the retained run.
  const ceiling = gaps[AMOUNT_LOOKBACK - 1]?.[6];
  return function check<T extends { finalMinor: number; at: number }>(
    low: T | null,
    start = -Infinity,
    end = Infinity,
    scope: "current" | "sale" | "window" = "window",
  ): T | null {
    if (low === null || (overflow && (scope === "current" || low.finalMinor > 0))) return null;
    if (scope === "current" && low.at < start) return null;
    if (ceiling != null && low.finalMinor > ceiling) return null;
    if (low.finalMinor === ceiling && "exact" in low) low = { ...low, exact: false };
    for (const [at, amount, discounted, next, expiry, reset] of gaps) {
      if (scope === "current" && reset && at > low.at) return null;
      if (
        amount === null ||
        amount > low.finalMinor ||
        at >= end ||
        (scope === "sale" && !discounted)
      )
        continue;
      if (
        at < start &&
        (scope === "current" ||
          (next !== null && next <= start) ||
          (expiry !== null && expiry <= start))
      )
        continue;
      if (amount < low.finalMinor) return null;
      // A surviving tie proves the amount, but may be a continuation.
      if (next === low.at && "exact" in low) low = { ...low, exact: false };
    }
    return low;
  };
}
