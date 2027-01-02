import { DAY_MS } from "./engine";
import { isValidMinorAmount } from "./money";

export interface HistoryPoint {
  observed_at: number;
  sale_ends_at?: number | null;
  status: string;
  currency: string | null;
  final_minor: number | null;
}

export interface Low {
  finalMinor: number;
  at: number;
  exact: boolean;
}

export interface Lows {
  trackedSince: number;
  allTime: Low | null;
  months12: Low | null;
  months3: Low | null;
}

export const WINDOWS = { months3: 90 * DAY_MS, months12: 365 * DAY_MS } as const;

function effectiveFinal(point: HistoryPoint, currency: string): number | null {
  return point.status === "priced" &&
    point.currency === currency &&
    isValidMinorAmount(point.final_minor)
    ? point.final_minor
    : null;
}

function isLower(low: Low | null, finalMinor: number, at: number): boolean {
  return (
    low === null || finalMinor < low.finalMinor || (finalMinor === low.finalMinor && at > low.at)
  );
}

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
  const lows: Lows = {
    trackedSince: history[0].observed_at,
    allTime: null,
    months12: null,
    months3: null,
  };
  let periodStart = 0;
  let final = effectiveFinal(history[0], currency);
  for (let index = 0; index < history.length; index += 1) {
    // The current all-time cache resets on a priced currency change.
    // The rolling windows still cover every period in the requested currency.
    const point = history[index];
    if (point.final_minor !== null && point.currency !== currency && point.status === "priced") {
      lows.allTime = null;
    }
    const next = history[index + 1];
    const nextFinal = next === undefined ? null : effectiveFinal(next, currency);
    const saleEnd = point.sale_ends_at ?? Infinity;
    if (nextFinal === final && (!next || saleEnd >= next.observed_at)) continue;

    if (final !== null) {
      const end = Math.min(next?.observed_at ?? Infinity, saleEnd);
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
