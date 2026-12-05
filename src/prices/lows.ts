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

function isLower(low: Low | null, finalMinor: number, at: number): boolean {
  return low === null || finalMinor < low.finalMinor || (finalMinor === low.finalMinor && at > low.at);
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
  const yearStart = now - WINDOWS.months12;
  const quarterStart = now - WINDOWS.months3;
  const lows: Lows = { trackedSince: history[0].observed_at, allTime: null, months12: null, months3: null };
  let periodStart = 0;
  let final = effectiveFinal(history[0], currency);
  for (let index = 0; index < history.length; index += 1) {
    const next = history[index + 1];
    const nextFinal = next === undefined ? null : effectiveFinal(next, currency);
    if (nextFinal === final) continue;

    // The final price stays in effect up to the next change, even if its period began
    // before the window. Visit each period once for all three lows.
    if (final !== null) {
      const end = next?.observed_at ?? Infinity;
      const at = history[periodStart].observed_at;
      const allTime = isLower(lows.allTime, final, at);
      const months12 = end > yearStart && isLower(lows.months12, final, at);
      const months3 = end > quarterStart && isLower(lows.months3, final, at);
      if (allTime || months12 || months3) {
        const low = { finalMinor: final, at, exact: historyComplete || periodStart > 0 };
        if (allTime) lows.allTime = low;
        if (months12) lows.months12 = { ...low };
        if (months3) lows.months3 = { ...low };
      }
    }
    periodStart = index + 1;
    final = nextFinal;
  }
  return lows;
}
