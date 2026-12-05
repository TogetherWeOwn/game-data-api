import { describe, expect, it } from "vitest";
import { DAY_MS } from "../src/prices/engine";
import { computeLows, type HistoryPoint } from "../src/prices/lows";

const now = Date.parse("2026-12-02T00:00:00Z");
const priced = (daysAgo: number, finalMinor: number, currency = "USD"): HistoryPoint => ({
  observed_at: now - daysAgo * DAY_MS,
  status: "priced",
  currency,
  final_minor: finalMinor,
});

describe("computeLows", () => {
  it("counts the price in effect at the start of each window", () => {
    // 1000 from 400 days ago, 500 from 200 days ago, 900 from 100 days ago, 800 from 10 days ago.
    const history = [priced(400, 1000), priced(200, 500), priced(100, 900), priced(10, 800)];
    const lows = computeLows(history, "USD", now)!;
    expect(lows.allTime).toEqual({ finalMinor: 500, at: now - 200 * DAY_MS, exact: true });
    expect(lows.months12).toEqual({ finalMinor: 500, at: now - 200 * DAY_MS, exact: true });
    // 900 was in effect 90 days ago (set 100 days ago); 800 since 10 days ago.
    expect(lows.months3).toEqual({ finalMinor: 800, at: now - 10 * DAY_MS, exact: true });
    expect(lows.trackedSince).toBe(now - 400 * DAY_MS);
  });

  it("counts the price already in effect when the window opens as the low", () => {
    // 300 from 120 days ago until 30 days ago, then 900: the 3-month low is the 300 in effect at its start.
    const history = [priced(120, 300), priced(30, 900)];
    expect(computeLows(history, "USD", now)!.months3).toEqual({ finalMinor: 300, at: now - 120 * DAY_MS, exact: true });
  });

  it("excludes the price that a change replaced exactly at the window start", () => {
    const history = [priced(400, 100), priced(365, 200), priced(90, 300)];
    const lows = computeLows(history, "USD", now)!;
    expect(lows.allTime?.finalMinor).toBe(100);
    expect(lows.months12?.finalMinor).toBe(200);
    expect(lows.months3?.finalMinor).toBe(300);
  });

  it("traces a low's period back past the window start through same-price changes", () => {
    // 300 since 200 days ago, a list-price-only change at 95 days, then 900 from 30 days ago.
    const history = [priced(400, 1000), priced(200, 300), priced(95, 300), priced(30, 900)];
    expect(computeLows(history, "USD", now)!.months3).toEqual({ finalMinor: 300, at: now - 200 * DAY_MS, exact: true });
  });

  it("marks a low whose period runs past the start of a truncated history as not exact", () => {
    // The slice starts mid-run at 300 (the product was seen earlier): the low held since then or before.
    const slice = [priced(200, 300), priced(95, 300), priced(30, 900)];
    expect(computeLows(slice, "USD", now, false)!.months3).toEqual({ finalMinor: 300, at: now - 200 * DAY_MS, exact: false });
    // A later, separate period at the low is exact even in a truncated slice.
    const later = [priced(200, 300), priced(100, 900), priced(40, 300)];
    expect(computeLows(later, "USD", now, false)!.months3).toEqual({ finalMinor: 300, at: now - 40 * DAY_MS, exact: true });
  });

  it("reports the latest period at the low", () => {
    const history = [priced(50, 700), priced(40, 1000), priced(30, 700)];
    expect(computeLows(history, "USD", now)!.months3).toEqual({ finalMinor: 700, at: now - 30 * DAY_MS, exact: true });
  });

  it("does not restart a low's period on a discount-only change at the same final price", () => {
    // 500 from 60 days ago; at 40 days a list-price-only change keeps the final at 500.
    const history = [priced(60, 500), priced(40, 500), priced(20, 900)];
    expect(computeLows(history, "USD", now)!.months3).toEqual({ finalMinor: 500, at: now - 60 * DAY_MS, exact: true });
  });

  it("ignores unpriced periods and other currencies", () => {
    const history: HistoryPoint[] = [
      priced(20, 100, "EUR"),
      { observed_at: now - 15 * DAY_MS, status: "unavailable", currency: null, final_minor: null },
      priced(5, 1500),
    ];
    expect(computeLows(history, "USD", now)!.allTime).toEqual({ finalMinor: 1500, at: now - 5 * DAY_MS, exact: true });
  });

  it("returns null without history", () => {
    expect(computeLows([], "USD", now)).toBeNull();
  });
});
