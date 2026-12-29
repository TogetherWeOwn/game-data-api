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
    const history = [priced(400, 1000), priced(200, 500), priced(100, 900), priced(10, 800)];
    const lows = computeLows(history, "USD", now)!;
    expect(lows.allTime).toEqual({ finalMinor: 500, at: now - 200 * DAY_MS, exact: true });
    expect(lows.months12).toEqual({ finalMinor: 500, at: now - 200 * DAY_MS, exact: true });
    expect(lows.months3).toEqual({ finalMinor: 800, at: now - 10 * DAY_MS, exact: true });
    expect(lows.trackedSince).toBe(now - 400 * DAY_MS);
  });

  it.each([
    {
      event: "a same-price observation",
      point: priced(390, 300),
      startDaysAgo: 400,
      exact: false,
    },
    {
      event: "an unavailable period",
      point: {
        observed_at: now - 390 * DAY_MS,
        status: "unavailable",
        currency: null,
        final_minor: null,
      },
      startDaysAgo: 380,
      exact: true,
    },
    {
      event: "a foreign-currency period at the same amount",
      point: priced(390, 300, "EUR"),
      startDaysAgo: 380,
      exact: true,
    },
  ])(
    "reports the carried low's start after $event in truncated history",
    ({ point, startDaysAgo, exact }) => {
      const history = [priced(400, 300), point, priced(380, 300), priced(10, 900)];
      const expectedLow = { finalMinor: 300, at: now - startDaysAgo * DAY_MS, exact };

      expect(computeLows(history, "USD", now, false)).toEqual({
        trackedSince: now - 400 * DAY_MS,
        allTime: expectedLow,
        months12: expectedLow,
        months3: expectedLow,
      });
    },
  );

  it("counts the price already in effect when the window opens as the low", () => {
    const history = [priced(120, 300), priced(30, 900)];
    expect(computeLows(history, "USD", now)!.months3).toEqual({
      finalMinor: 300,
      at: now - 120 * DAY_MS,
      exact: true,
    });
  });

  it("excludes the price that a change replaced exactly at the window start", () => {
    const history = [priced(400, 100), priced(365, 200), priced(90, 300)];
    const lows = computeLows(history, "USD", now)!;
    expect(lows.allTime?.finalMinor).toBe(100);
    expect(lows.months12?.finalMinor).toBe(200);
    expect(lows.months3?.finalMinor).toBe(300);
  });

  it("traces a low's period back past the window start through same-price changes", () => {
    const history = [priced(400, 1000), priced(200, 300), priced(95, 300), priced(30, 900)];
    expect(computeLows(history, "USD", now)!.months3).toEqual({
      finalMinor: 300,
      at: now - 200 * DAY_MS,
      exact: true,
    });
  });

  it("marks a low whose period runs past the start of a truncated history as not exact", () => {
    const slice = [priced(200, 300), priced(95, 300), priced(30, 900)];
    expect(computeLows(slice, "USD", now, false)!.months3).toEqual({
      finalMinor: 300,
      at: now - 200 * DAY_MS,
      exact: false,
    });
    const later = [priced(200, 300), priced(100, 900), priced(40, 300)];
    expect(computeLows(later, "USD", now, false)!.months3).toEqual({
      finalMinor: 300,
      at: now - 40 * DAY_MS,
      exact: true,
    });
  });

  it("reports the latest period at the low", () => {
    const history = [priced(50, 700), priced(40, 1000), priced(30, 700)];
    expect(computeLows(history, "USD", now)!.months3).toEqual({
      finalMinor: 700,
      at: now - 30 * DAY_MS,
      exact: true,
    });
  });

  it("does not restart a low's period on a discount-only change at the same final price", () => {
    const history = [priced(60, 500), priced(40, 500), priced(20, 900)];
    expect(computeLows(history, "USD", now)!.months3).toEqual({
      finalMinor: 500,
      at: now - 60 * DAY_MS,
      exact: true,
    });
  });

  it("ignores unpriced periods and other currencies", () => {
    const history: HistoryPoint[] = [
      priced(20, 100, "EUR"),
      { observed_at: now - 15 * DAY_MS, status: "unavailable", currency: null, final_minor: null },
      priced(5, 1500),
    ];
    expect(computeLows(history, "USD", now)!.allTime).toEqual({
      finalMinor: 1500,
      at: now - 5 * DAY_MS,
      exact: true,
    });
  });

  it("returns null without history", () => {
    expect(computeLows([], "USD", now)).toBeNull();
  });
});
