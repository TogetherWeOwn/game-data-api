import { DAY_MS } from "./engine";

export interface HistoryPoint {
  observed_at: number;
  status: string;
  currency: string | null;
  final_minor: number | null;
}

export interface Low {
  finalMinor: number;
  /** When the most recent period at this price began. */
  at: number;
  /**
   * False when the period runs back to the start of the supplied history and that history is not
   * the product's whole history: the period began at `at` or earlier.
   */
  exact: boolean;
}

export interface Lows {
  /** The earliest observation: lows cannot see further back than this. */
  trackedSince: number;
  allTime: Low | null;
  months12: Low | null;
  months3: Low | null;
}

export const WINDOWS = { months3: 90 * DAY_MS, months12: 365 * DAY_MS } as const;

function effectiveFinal(point: HistoryPoint, currency: string): number | null {
  return point.status === "priced" && point.currency === currency ? point.final_minor : null;
}

/**
 * The lowest final price in `currency` in effect at any moment of [windowStart, now].
 * History holds changes and daily confirmations, so the point in effect at windowStart (the last one at
 * or before it) counts as well as every point inside the window. `at` is the start of the
 * latest period at that price: consecutive points with the same effective final price (a
 * discount- or list-price-only change) are one period, traced back past windowStart through
 * whatever earlier history is supplied.
 */
function lowSince(
  history: readonly HistoryPoint[],
  currency: string,
  windowStart: number,
  historyComplete: boolean,
): Low | null {
  let firstInWindow = 0;
  for (let index = 0; index < history.length; index += 1) {
    if (history[index].observed_at <= windowStart) {
      firstInWindow = index;
    }
  }
  const periodStart: number[] = [];
  // Whether a point's period reaches back to the first supplied point (and maybe beyond it).
  const reachesFirst: boolean[] = [];
  for (let index = 0; index < history.length; index += 1) {
    const final = effectiveFinal(history[index], currency);
    const continues = index > 0 && final !== null && effectiveFinal(history[index - 1], currency) === final;
    periodStart.push(continues ? periodStart[index - 1] : history[index].observed_at);
    reachesFirst.push(continues ? reachesFirst[index - 1] : index === 0);
  }
  let low: Low | null = null;
  for (let index = firstInWindow; index < history.length; index += 1) {
    const final = effectiveFinal(history[index], currency);
    if (final !== null && (low === null || final < low.finalMinor || (final === low.finalMinor && periodStart[index] > low.at))) {
      low = { finalMinor: final, at: periodStart[index], exact: historyComplete || !reachesFirst[index] };
    }
  }
  return low;
}

/**
 * `history` must be sorted by observed_at ascending and belong to one product and region.
 * `historyComplete` says whether it starts at the product's first observation (the read path
 * supplies a bounded slice, so a long same-price run before the window can be cut off).
 */
export function computeLows(
  history: readonly HistoryPoint[],
  currency: string,
  now: number,
  historyComplete = true,
): Lows | null {
  if (history.length === 0) {
    return null;
  }
  return {
    trackedSince: history[0].observed_at,
    allTime: lowSince(history, currency, Number.NEGATIVE_INFINITY, historyComplete),
    months12: lowSince(history, currency, now - WINDOWS.months12, historyComplete),
    months3: lowSince(history, currency, now - WINDOWS.months3, historyComplete),
  };
}
