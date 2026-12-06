import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DAY_MS, HOUR_MS } from "../src/prices/engine";
import { dueListingWork, refreshListingEntry, releaseLeases } from "../src/prices/listing";
import {
  baselineShare, MIN_BASELINE_SAMPLES, observeSaleWindows, isHalfHourSample,
} from "../src/prices/observed-sale";
import worker from "../src/index";
import { priceHealth } from "../src/prices/overview";
import type { PlanEntry, PriceListingMessage, StoreAdapter } from "../src/prices/types";
import { dreamgameAdapter } from "../src/stores/dreamgame/adapter";
import { nuuvemAdapter } from "../src/stores/nuuvem/adapter";
import { NUUVEM_REGIONS, sellersEntry } from "../src/stores/nuuvem/plan";
import games from "./fixtures/dreamgame/games_p2.html?raw";
import promo from "./fixtures/nuuvem/br_promo_p1.html?raw";

// Replays of recorded store pages through the real listing write path on local D1.
// Nuuvem (direct): the 20 best-seller cards of a live promo page (2026-12-02), all on sale.
// Dreamgame (home line): games page 2 from the home line (2026-12-03), 24 products, none on sale.

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch(["store_discount_sample", "store_observed_sale", "price_current", "game_price_snapshot", "price_check", "store_canary", "job_lease"]
    .map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
});

const promoCards = promo.match(/<article[\s\S]*<\/article>/)![0]
  .replace(/&quot;e&quot;:&quot;[^&]*&quot;/g, "&quot;e&quot;:&quot;2027-06-30T23:59:59.000-03:00&quot;");
/** The promo cards with the first `onSale` still discounted and the rest back at their base price. */
function nuuvemPage(onSale: number): string {
  let index = 0;
  const cards = promoCards.replace(/data-price="([^"]*)" data-base-price="([^"]*)"/g, (whole, _price, base: string) =>
    index++ < onSale ? whole : `data-price="${base}" data-base-price="${base}"`);
  return `<section id="home-products-best-sellers">${cards}</section>`;
}

/** Games page 2 with its first `onSale` products 40% off. */
function dreamgamePage(onSale: number): string {
  let index = 0;
  return games.replace(
    /"OldPrice": null, "OldPriceValue": 0\.0, "CatalogPrice": null, "Price": "\$([\d.]+)", "PriceValue": ([\d.]+)/g,
    (whole, shown: string, value: string) => {
      if (index++ >= onSale) return whole;
      const final = (Math.round(Number(value) * 60) / 100).toFixed(2);
      return `"OldPrice": "$${shown}", "OldPriceValue": ${value}, "CatalogPrice": null, "Price": "$${final}", "PriceValue": ${final}`;
    });
}

interface Replay {
  adapter: StoreAdapter;
  entry: PlanEntry;
  page: (onSale: number) => string;
  /** Products on sale outside the store-wide sale. */
  usual: number;
  storeWide: number;
}

const replays: Record<"direct" | "home_line", Replay> = {
  direct: { adapter: nuuvemAdapter, entry: sellersEntry(NUUVEM_REGIONS[0]), page: nuuvemPage, usual: 4, storeWide: 20 },
  home_line: {
    adapter: dreamgameAdapter,
    entry: { key: "dreamgame:us:full:p2", url: "https://www.dreamgame.com/en/games?orderby=5&pagenumber=2" },
    page: dreamgamePage,
    usual: 3,
    storeWide: 20,
  },
};

async function sweep({ adapter, entry, page }: Replay, onSale: number, at: number) {
  const message: PriceListingMessage = {
    kind: "price.listing", store: adapter.store, region: adapter.regions[0].code, entry, sweep: "full", sweepAt: at, first: false,
  };
  const outcome = await refreshListingEntry(env, adapter, message, async () => new Response(page(onSale)), () => at);
  expect(outcome.result).not.toBe("failed");
}

async function canaryEveryHours(adapter: StoreAdapter, at: number): Promise<number | null> {
  const work = await dueListingWork(env, adapter, at, { canaryOnly: true });
  await releaseLeases(env.DB, work.leases);
  const lease = work.leases.find((key) => key.startsWith(`canary:${adapter.store}:`));
  return lease === undefined ? null : Number(lease.split(":")[2]) / HOUR_MS;
}

const openGate = (store: string, at: number) => env.DB.prepare(
  "INSERT INTO store_canary (store, last_run_at, last_pass_at, streak_started_at, enabled_at) VALUES (?1, ?2, ?2, ?2, ?2)",
).bind(store, at).run();

/** Monday 2026-12-07 00:07 UTC: the hourly cron's minute. */
const T0 = Date.UTC(2026, 11, 7, 0, 7);

/** Four days of samples every 6 h at the usual discount share. */
async function warmBaseline(replay: Replay) {
  await sweep(replay, replay.usual, T0 - HOUR_MS);
  for (let i = 0; i < 16; i += 1) {
    expect(await observeSaleWindows(env.DB, T0 + i * 6 * HOUR_MS)).toMatchObject({ opened: [], closed: [] });
  }
  return T0 + 4 * DAY_MS;
}

describe.each(Object.entries(replays))("observed sale window (%s store)", (_kind, replay) => {
  const { adapter } = replay;

  it("opens on a persistent store-wide rise, runs the canary hourly and closes when the share falls back", async () => {
    await openGate(adapter.store, T0 - DAY_MS);
    const t = await warmBaseline(replay);
    expect(await canaryEveryHours(adapter, t)).toBe(6);

    // A false-positive spike: one sweep reads the whole page discounted and its prices stay in
    // price_current for hours. Samples keep seeing it, but no later read re-confirms the discounts,
    // so no window. Another page of the region that succeeds after the first raised sample (here
    // confirming a product that is not on this page) does not count as that re-read.
    await sweep(replay, replay.storeWide, t - 10 * 60_000);
    await env.DB.prepare(`INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, confirmed, confirmed_count)
      VALUES (?1, ?2, 'unrelated:page', ?3, ?3, json_object('other-product', ?3), 1)`)
      .bind(adapter.store, adapter.regions[0].code, t + 20 * 60_000).run();
    for (const at of [t, t + 28 * 60_000, t + HOUR_MS, t + HOUR_MS + 28 * 60_000, t + 2 * HOUR_MS]) {
      expect(await observeSaleWindows(env.DB, at)).toMatchObject({ sampled: 1, opened: [], closed: [] });
    }
    // The next sweep reads the usual prices.
    await sweep(replay, replay.usual, t + 2 * HOUR_MS + 20 * 60_000);
    expect(await observeSaleWindows(env.DB, t + 2 * HOUR_MS + 28 * 60_000)).toMatchObject({ opened: [] });

    // A partial refresh: two more products on sale stay under the threshold.
    await sweep(replay, replay.usual + 2, t + 3 * HOUR_MS);
    await sweep(replay, replay.usual + 2, t + 3 * HOUR_MS + 20 * 60_000);
    expect(await observeSaleWindows(env.DB, t + 3 * HOUR_MS + 7 * 60_000)).toMatchObject({ opened: [] });
    expect(await observeSaleWindows(env.DB, t + 3 * HOUR_MS + 35 * 60_000)).toMatchObject({ opened: [] });

    // The store-wide sale starts at 18:00 and the sweep after it reads it. The 19:07 sample sees the
    // rise; the 19:35 and 20:07 samples still wait for a refresh after 19:07. The 20:15 refresh
    // still reads the sale, so the 20:35 half-hour sample opens the window.
    const opening = t + 18 * HOUR_MS;
    const opened = opening + 2 * HOUR_MS + 35 * 60_000;
    await sweep(replay, replay.storeWide, opening + 20 * 60_000);
    expect(await observeSaleWindows(env.DB, opening + 35 * 60_000, { confirmOnly: true })).toMatchObject({ sampled: 0 });
    expect(await observeSaleWindows(env.DB, opening + HOUR_MS + 7 * 60_000)).toMatchObject({ sampled: 1, opened: [] });
    expect(await observeSaleWindows(env.DB, opening + HOUR_MS + 35 * 60_000, { confirmOnly: true })).toMatchObject({ sampled: 1, opened: [] });
    expect(await observeSaleWindows(env.DB, opening + 2 * HOUR_MS + 7 * 60_000)).toMatchObject({ opened: [] });
    await sweep(replay, replay.storeWide, opening + 2 * HOUR_MS + 15 * 60_000);
    expect(await observeSaleWindows(env.DB, opened, { confirmOnly: true })).toMatchObject({ opened: [adapter.store] });
    // A retried cron at the same time changes nothing.
    expect(await observeSaleWindows(env.DB, opened)).toMatchObject({ sampled: 0, opened: [] });
    expect(await canaryEveryHours(adapter, opened + 60_000)).toBe(1);
    const during = (await priceHealth(env, opened + 60_000))[adapter.store].canary;
    expect(during).toMatchObject({
      cadence_hours: 1,
      observed_sale_window: {
        source: "observed_discount_share",
        state: "open",
        opened_at: new Date(opened).toISOString(),
        closed_at: null,
      },
      sale_window: null,
    });
    expect(during?.observed_sale_window?.baseline_share).toBeLessThan(0.25);
    expect(during?.observed_sale_window?.opened_share).toBeGreaterThan(0.75);

    // Days into the sale the window stays open and its samples stay out of the baseline.
    expect(await observeSaleWindows(env.DB, opening + 5 * DAY_MS)).toMatchObject({ opened: [], closed: [] });

    // The sale ends; the next sweep reads the usual prices and the next sample closes the window.
    const closing = opening + 7 * DAY_MS;
    await sweep(replay, replay.usual, closing + 20 * 60_000);
    expect(await observeSaleWindows(env.DB, closing + 35 * 60_000)).toMatchObject({ closed: [adapter.store] });
    expect(await canaryEveryHours(adapter, closing + HOUR_MS)).toBe(6);
    expect((await priceHealth(env, closing + HOUR_MS))[adapter.store].canary).toMatchObject({
      cadence_hours: 6,
      observed_sale_window: { state: "closed", closed_at: new Date(closing + 35 * 60_000).toISOString() },
    });
  });

  it("does not open for a new store without a baseline", async () => {
    await openGate(adapter.store, T0);
    await sweep(replay, replay.storeWide, T0 - HOUR_MS);
    for (let i = 0; i < 8; i += 1) {
      expect(await observeSaleWindows(env.DB, T0 + i * 30 * 60_000)).toMatchObject({ sampled: 1, opened: [] });
    }
  });
});

/** Warms the baseline, then reads a store-wide sale in two sweeps; returns when the window opened. */
async function openWindow(replay: Replay): Promise<number> {
  const t = await warmBaseline(replay);
  await sweep(replay, replay.storeWide, t + 10 * 60_000);
  await observeSaleWindows(env.DB, t + 35 * 60_000);
  await sweep(replay, replay.storeWide, t + 50 * 60_000);
  expect(await observeSaleWindows(env.DB, t + HOUR_MS + 7 * 60_000)).toMatchObject({ opened: [replay.adapter.store] });
  return t + HOUR_MS + 7 * 60_000;
}

describe("observed sale window lifetime", () => {
  const replay = replays.direct;
  const openRow = () => env.DB.prepare("SELECT * FROM store_observed_sale WHERE closed_at IS NULL").first();

  it("closes after 28 days even if the share never falls back", async () => {
    const opened = await openWindow(replay);
    expect(await observeSaleWindows(env.DB, opened + 27 * DAY_MS)).toMatchObject({ closed: [] });
    expect(await observeSaleWindows(env.DB, opened + 28 * DAY_MS)).toMatchObject({ closed: ["nuuvem"] });
    expect(await openRow()).toBeNull();
    // Its raised samples stay out of the baseline, so it does not reopen on the same share.
    expect(await observeSaleWindows(env.DB, opened + 28 * DAY_MS + HOUR_MS)).toMatchObject({ opened: [] });
  });

  it("closes a window whose store lost its prices instead of leaving it open", async () => {
    const opened = await openWindow(replay);
    await env.DB.prepare(`UPDATE price_current SET status = 'unavailable', currency = NULL, initial_minor = NULL,
      final_minor = NULL, discount_percent = NULL, sale_ends_at = NULL WHERE store = 'nuuvem'`).run();
    expect(await observeSaleWindows(env.DB, opened + 30 * 60_000, { confirmOnly: true })).toMatchObject({ sampled: 0, closed: ["nuuvem"] });
    expect(await env.DB.prepare("SELECT closed_share FROM store_observed_sale").first()).toEqual({ closed_share: 0 });
  });

  it("reopens for the next sale once the share has fallen back", async () => {
    const opened = await openWindow(replay);
    await sweep(replay, replay.usual, opened + HOUR_MS);
    expect(await observeSaleWindows(env.DB, opened + HOUR_MS + 28 * 60_000)).toMatchObject({ closed: ["nuuvem"] });
    const next = opened + 3 * DAY_MS;
    await sweep(replay, replay.storeWide, next);
    await observeSaleWindows(env.DB, next + 7 * 60_000);
    await sweep(replay, replay.storeWide, next + 20 * 60_000);
    expect(await observeSaleWindows(env.DB, next + 35 * 60_000, { confirmOnly: true })).toMatchObject({ opened: ["nuuvem"] });
    expect(await env.DB.prepare("SELECT COUNT(*) AS windows FROM store_observed_sale").first()).toEqual({ windows: 2 });
  });
});

describe("observed sale window with a closed gate or a Steam event", () => {
  it("keeps the closed gate's hourly canary and opens from the data alone", async () => {
    const replay = replays.home_line;
    const t = await warmBaseline(replay);
    expect(await canaryEveryHours(replay.adapter, t)).toBe(1);
    await sweep(replay, replay.storeWide, t + 10 * 60_000);
    await observeSaleWindows(env.DB, t + 35 * 60_000);
    await sweep(replay, replay.storeWide, t + 50 * 60_000);
    expect(await observeSaleWindows(env.DB, t + HOUR_MS + 7 * 60_000)).toMatchObject({ opened: ["dreamgame"] });
    expect(await canaryEveryHours(replay.adapter, t + HOUR_MS + 8 * 60_000)).toBe(1);
    // The gate check comes first: sweeps stay off until the canary passes again.
    const work = await dueListingWork(env, replay.adapter, t + HOUR_MS + 8 * 60_000);
    await releaseLeases(env.DB, work.leases);
    expect(work.pages).toEqual([]);
  });

  it("shows both Steam windows by source and stays hourly while either is open", async () => {
    const opens = Date.parse("2026-12-17T18:00:00Z");
    await openGate("steam", opens - DAY_MS);
    await env.DB.prepare(`INSERT INTO store_observed_sale (store, opened_at, baseline_share, opened_share)
      VALUES ('steam', ?1, 0.1, 0.6)`).bind(opens + HOUR_MS).run();
    const health = await priceHealth(env, opens + 2 * HOUR_MS);
    expect(health.steam.canary).toMatchObject({
      cadence_hours: 1,
      observed_sale_window: { source: "observed_discount_share", state: "open", baseline_share: 0.1 },
      sale_window: { source: "steamworks_calendar", starts_at: "2026-12-17T18:00:00.000Z" },
    });
    await env.DB.prepare("UPDATE store_observed_sale SET closed_at = ?1, closed_share = 0.1").bind(opens + DAY_MS).run();
    const steam = (await import("../src/prices/steam")).steamAdapter;
    expect(await canaryEveryHours(steam, opens + 2 * DAY_MS)).toBe(1);
    // The calendar is untouched: price_sale_event stays Steamworks-only.
    const { results } = await env.DB.prepare("SELECT DISTINCT store FROM price_sale_event").all<{ store: string }>();
    expect(results.map(({ store }) => store)).toEqual(["steam"]);
  });
});

describe("observed sale cron", () => {
  it("confirms elevated stores from the five-minute cron at minute 35 only", async () => {
    await sweep(replays.direct, replays.direct.usual, T0);
    await sweep(replays.home_line, replays.home_line.usual, T0);
    const run = (scheduledTime: number) =>
      worker.scheduled({ cron: "*/5 * * * *", scheduledTime, noRetry() {} } as ScheduledController, env);
    const samples = async () => (await env.DB.prepare("SELECT store, sampled_at FROM store_discount_sample ORDER BY sampled_at, store").all()).results;
    // Nothing is pending: the half-hour sample reads no prices.
    await run(T0 + 28 * 60_000);
    expect(await samples()).toEqual([]);
    await observeSaleWindows(env.DB, T0 + HOUR_MS);
    await env.DB.prepare("UPDATE store_discount_sample SET elevated = 1").run();
    await run(T0 + HOUR_MS + 23 * 60_000);
    await run(T0 + HOUR_MS + 28 * 60_000);
    expect(await samples()).toEqual([
      { store: "dreamgame", sampled_at: T0 + HOUR_MS },
      { store: "nuuvem", sampled_at: T0 + HOUR_MS },
      { store: "dreamgame", sampled_at: T0 + HOUR_MS + 28 * 60_000 },
      { store: "nuuvem", sampled_at: T0 + HOUR_MS + 28 * 60_000 },
    ]);
  });
});

/** D1 whose store-wide count reads fail as overloaded `overloaded` times, then report `rowsRead` rows read. */
function strainedDb(overloaded: number, rowsRead = 0) {
  const state = { attempts: 0, left: overloaded };
  const db = {
    batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements),
    prepare: (sql: string) => {
      const statement = env.DB.prepare(sql);
      if (!sql.includes("COUNT(*) AS priced")) return statement;
      return { bind: (...values: unknown[]) => ({ all: async () => {
        state.attempts += 1;
        if (state.left-- > 0) throw new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long.");
        const result = await statement.bind(...values).all();
        return { ...result, meta: { ...result.meta, rows_read: rowsRead } };
      } }) };
    },
  } as unknown as Parameters<typeof observeSaleWindows>[0];
  return { db, state };
}

describe("observed sale D1 pacing", () => {
  const stores = () => Object.keys(replays).length;
  const seed = async () => {
    await sweep(replays.direct, replays.direct.usual, T0);
    await sweep(replays.home_line, replays.home_line.usual, T0);
  };

  it("retries an overloaded store read after the wait, then samples as usual", async () => {
    await seed();
    const { db, state } = strainedDb(2);
    const waits = vi.spyOn(globalThis, "setTimeout");
    try {
      const summary = await observeSaleWindows(db, T0, { pauseMs: 0, retryWaitMs: 7 });
      expect(summary.sampled).toBeGreaterThanOrEqual(stores());
      expect(state.attempts).toBeGreaterThanOrEqual(2 + stores());
      expect(waits.mock.calls.filter(([, ms]) => ms === 7)).toHaveLength(2);
    } finally {
      waits.mockRestore();
    }
  });

  it("rejects once an overload outlasts the retries, and writes nothing", async () => {
    await seed();
    const { db, state } = strainedDb(10);
    await expect(observeSaleWindows(db, T0, { pauseMs: 0, retryWaitMs: 0 })).rejects.toThrow(/overloaded/);
    expect(state.attempts).toBe(3);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM store_discount_sample").first<{ n: number }>())?.n).toBe(0);
  });

  it("surfaces other D1 errors at once", async () => {
    await seed();
    const { db, state } = strainedDb(0);
    const failing = { ...db, prepare: (sql: string) => {
      if (sql.includes("COUNT(*) AS priced")) { state.attempts += 1; throw new Error("D1_ERROR: no such table: price_current"); }
      return db.prepare(sql);
    } } as typeof db;
    await expect(observeSaleWindows(failing, T0, { pauseMs: 0, retryWaitMs: 0 })).rejects.toThrow(/no such table/);
    expect(state.attempts).toBe(1);
  });

  it("pauses after a heavy store read and not after a light one", async () => {
    await seed();
    const pauses = async (rowsRead: number) => {
      const { db } = strainedDb(0, rowsRead);
      const waits = vi.spyOn(globalThis, "setTimeout");
      try {
        await observeSaleWindows(db, T0 + (rowsRead + 1) * HOUR_MS, { pauseMs: 9, retryWaitMs: 0 });
        return waits.mock.calls.filter(([, ms]) => ms === 9).length;
      } finally {
        waits.mockRestore();
      }
    };
    expect(await pauses(10)).toBe(0);
    // The first store is read without a pause; every later one follows a heavy read.
    expect(await pauses(5_000)).toBeGreaterThanOrEqual(1);
  });
});

describe("observed sale baseline", () => {
  const sample = (at: number, discounted: number, inWindow = 0) =>
    ({ store: "x", sampled_at: at, priced: 100, discounted, elevated: 0, in_window: inWindow });

  it("needs enough samples over three days and ignores samples taken in a window", () => {
    const now = 10 * DAY_MS;
    const spread = Array.from({ length: MIN_BASELINE_SAMPLES }, (_, i) => sample(now - 4 * DAY_MS + i * 6 * HOUR_MS, 10));
    expect(baselineShare(spread, now)).toBe(0.1);
    expect(baselineShare(spread.slice(1), now)).toBeNull();
    const recent = Array.from({ length: 40 }, (_, i) => sample(now - (i + 1) * HOUR_MS, 10));
    expect(baselineShare(recent, now)).toBeNull();
    expect(baselineShare([...spread, ...spread.map((s) => ({ ...s, sampled_at: s.sampled_at + 1, discounted: 90, in_window: 1 }))], now)).toBe(0.1);
  });

  it("adds the half-hour sample at minute 35 of the five-minute cron", () => {
    expect(isHalfHourSample(Date.UTC(2026, 11, 17, 18, 35))).toBe(true);
    expect(isHalfHourSample(Date.UTC(2026, 11, 17, 18, 30))).toBe(false);
    expect(isHalfHourSample(Date.UTC(2026, 11, 17, 18, 5))).toBe(false);
  });
});

describe("observed sale region count index", () => {
  /** Priced, discounted rows; `status` other than 'priced' leaves every amount NULL as the table requires. */
  const rows = (store: string, region: string, specs: { status: string; discount?: number; count: number }[]) => {
    const statements: D1PreparedStatement[] = [];
    let id = 0;
    for (const { status, discount = 0, count } of specs) {
      for (let i = 0; i < count; i += 1, id += 1) {
        const priced = status === "priced";
        statements.push(env.DB.prepare(`INSERT INTO price_current
          (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent, state_key, changed_at,
           source_route, fetch_step, api_sellable, source_ref, first_seen_at)
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'k', ?9, 'store_api', 'direct', 1, 'fixture', ?9)`)
          .bind(store, `${status}-${discount}-${id}`, region, status, priced ? "USD" : null, priced ? 1000 : null,
            priced ? 1000 - discount * 10 : null, priced ? discount : null, T0));
      }
    }
    return statements;
  };

  /** Runs the hourly scan and keeps the count statement's SQL, binds and rows read. */
  async function scan(at: number) {
    const counts: { sql: string; values: unknown[]; rowsRead: number | undefined }[] = [];
    const db = {
      batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements),
      prepare: (sql: string) => {
        const statement = env.DB.prepare(sql);
        if (!sql.includes("COUNT(*) AS priced")) return statement;
        return { bind: (...values: unknown[]) => ({ all: async () => {
          const result = await statement.bind(...values).all();
          counts.push({ sql, values, rowsRead: result.meta.rows_read });
          return result;
        } }) };
      },
    } as unknown as Parameters<typeof observeSaleWindows>[0];
    await observeSaleWindows(db, at, { pauseMs: 0, retryWaitMs: 0 });
    return counts.filter(({ values }) => values[0] === "steam");
  }

  it("counts only the default region's priced rows, and reads only those entries", async () => {
    await env.DB.batch([
      // steam/us: 28 priced (20 discounted, 8 at 0 percent), 3 without a price, 2 unavailable.
      ...rows("steam", "us", [{ status: "priced", discount: 25, count: 20 }, { status: "priced", discount: 0, count: 8 },
        { status: "no_price", count: 3 }, { status: "unavailable", count: 2 }]),
      // Another region of the same store, and another store, must not change that count.
      ...rows("steam", "gb", [{ status: "priced", discount: 70, count: 50 }, { status: "no_price", count: 4 }]),
      ...rows("gog", "us", [{ status: "priced", discount: 70, count: 40 }]),
    ]);
    const [count] = await scan(T0);
    expect(count.values).toEqual(["steam", "us"]);
    expect(await env.DB.prepare("SELECT priced, discounted FROM store_discount_sample WHERE store = 'steam'").first())
      .toEqual({ priced: 28, discounted: 20 });
    // Reads the 28 priced entries of steam/us (plus the boundary), not the 5 other rows there or any other region's.
    expect(count.rowsRead).toBeLessThanOrEqual(29);
  });

  it("plans the count as a covering index search, not a primary key scan of the store", async () => {
    await env.DB.batch(rows("steam", "us", [{ status: "priced", discount: 25, count: 20 }]));
    const [count] = await scan(T0);
    const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${count.sql}`).bind(...count.values).all<{ detail: string }>();
    const detail = plan.results.map((row) => row.detail).join(" | ");
    expect(detail).toContain("COVERING INDEX price_current_region_discount (store=? AND region=?)");
    expect(detail).not.toContain("USING PRIMARY KEY");
  });
});
