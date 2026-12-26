import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { DAY_MS, utcDay } from "../src/prices/engine";
import { refreshListingEntry } from "../src/prices/listing";
import type { ListingAdapter, PriceListingMessage } from "../src/prices/types";
import { handleQueue } from "../src/queue";
import { eaAdapter, eaDetailRequest } from "../src/stores/ea";
import { emeraldBrowseEntry, XBOX_MARKETS, XBOX_PASSES } from "../src/stores/xbox/plan";
import { admin, migrate } from "./helpers";

const [us] = XBOX_MARKETS;
const TIERS = ["GAME_PASS_ULTIMATE", "GAME_PASS_PREMIUM", "GAME_PASS_PC"];
const TIER_IDS = Object.keys(XBOX_PASSES).filter((id) => TIERS.includes(XBOX_PASSES[id]));
const GAMES = 5;
const OBSERVED = GAMES * TIERS.length;
const LISTINGS = ["sale", "gamepass"] as const;
const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;

type Listing = (typeof LISTINGS)[number];

/** Each listing has its own games, so every page writes OBSERVED observations when tiers are on. */
const listingBody = (listing: Listing, tiers: boolean) => ({
  channels: { BROWSE: { totalItems: GAMES } },
  productSummaries: Array.from({ length: GAMES }, (_, index) => ({
    productId: `${listing.toUpperCase().padEnd(11, "X")}${index}`,
    title: `Synthetic ${listing} ${index}`,
    productKind: "GAME",
    ...(tiers && { includedWithPassesProductIds: TIER_IDS }),
    specificPrices: {
      purchaseable: [
        {
          eligibilityInfo: { eligibility: "None" },
          currency: "USD",
          listPrice: 29.99,
          msrp: 29.99,
        },
      ],
    },
  })),
});

/**
 * Adds up the rows D1 reports for each written table. After `stopAfter` price batches commit, every
 * later call fails, as it would for a Worker that stopped there.
 */
function meteredDb(rows: Record<string, number>, stopAfter = Infinity): D1Database {
  const targets = new WeakMap<object, { statement: D1PreparedStatement; table: string }>();
  let priceBatches = 0;
  const alive = () => {
    if (priceBatches >= stopAfter) throw new Error("synthetic stop");
  };
  const add = (table: string, { meta }: D1Result) => {
    rows[table] = (rows[table] ?? 0) + (meta.rows_written ?? 0);
  };
  const wrap = (statement: D1PreparedStatement, table: string): D1PreparedStatement => {
    const run = async () => {
      alive();
      const result = await statement.all<Record<string, unknown>>();
      add(table, result);
      return result;
    };
    const wrapped = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values), table),
      all: run,
      run,
      first: async (column?: string) => {
        const row = (await run()).results[0];
        return row === undefined ? null : column === undefined ? row : row[column];
      },
    } as unknown as D1PreparedStatement;
    targets.set(wrapped, { statement, table });
    return wrapped;
  };
  return {
    prepare: (sql: string) =>
      wrap(env.DB.prepare(sql), /(?:INTO|UPDATE|DELETE FROM)\s+(\w+)/.exec(sql)?.[1] ?? "none"),
    batch: async (statements: D1PreparedStatement[]) => {
      alive();
      const batch = statements.map((statement) => targets.get(statement)!);
      const results = await env.DB.batch(batch.map(({ statement }) => statement));
      results.forEach((result, index) => add(batch[index].table, result));
      if (batch.some(({ table }) => table === "price_check")) {
        priceBatches += 1;
        alive();
      }
      return results;
    },
  } as unknown as D1Database;
}

async function deliver(
  at: number,
  tiers: boolean,
  db: D1Database,
  onFetch?: () => Promise<unknown>,
) {
  await handleQueue(
    {
      queue: "test",
      messages: LISTINGS.map((listing) => ({
        id: listing,
        body: {
          kind: "price.listing",
          store: "xbox",
          region: "us",
          entry: emeraldBrowseEntry(listing, us),
          sweep: "hot",
          sweepAt: today,
          first: true,
        } satisfies PriceListingMessage,
        attempts: 1,
        timestamp: new Date(at),
        ack: () => {},
        retry: () => {},
      })),
    } as unknown as MessageBatch<unknown>,
    { ...env, DB: db },
    {
      fetcher: () => Promise.reject(new Error("no network")),
      now: () => at,
      fetchEntry: async (entry) => {
        await onFetch?.();
        return Response.json(listingBody(entry.key.split(":")[1] as Listing, tiers));
      },
    },
  );
}

async function estimate(day = utcDay(today), store = "xbox") {
  const response = await admin("/v1/prices/status?days=2");
  const { days } = await response.json<{ days: Record<string, number | string>[] }>();
  const row = days.find((entry) => entry.store === store && entry.day === day);
  const value = (name: string) => Number(row?.[name] ?? 0);
  const price = value("priceRowsWritten");
  const check = value("checkRowsWritten");
  const counter = value("counterRowsWritten");
  return { price, check, counter, observation: value("d1RowsWritten") - price - check - counter };
}

/** Rows D1 wrote that the admin estimate does not have, for each kind of row. */
async function uncounted(tiers: boolean, start: number, stopAfter?: number, retryAt = start) {
  const rows: Record<string, number> = {};
  const before = await estimate();
  if (stopAfter !== undefined) await deliver(start, tiers, meteredDb(rows, stopAfter));
  await deliver(retryAt, tiers, meteredDb(rows));
  const after = await estimate();
  return {
    price:
      (rows.game_price_snapshot ?? 0) + (rows.price_current ?? 0) - (after.price - before.price),
    check: (rows.price_check ?? 0) - (after.check - before.check),
    counter: (rows.price_refresh_day ?? 0) - (after.counter - before.counter),
    observation:
      (rows.product_subscription_observation ?? 0) - (after.observation - before.observation),
    observationsWritten: rows.product_subscription_observation ?? 0,
  };
}

beforeAll(migrate);

beforeEach(async () => {
  await env.DB.batch(
    [
      "price_current",
      "game_price_snapshot",
      "price_check",
      "price_refresh_day",
      "store_canary",
      "store_health",
      "listing_dispatch",
      "product_subscription_observation",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  );
  await env.DB.prepare(
    "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('xbox', ?1, ?1)",
  )
    .bind(today)
    .run();
});

it("counts every row of an uninterrupted read", async () => {
  expect(await uncounted(true, today + 1000)).toEqual({
    price: 0,
    check: 0,
    counter: 0,
    observation: 0,
    observationsWritten: 2 * OBSERVED,
  });
});

it.each([
  { stop: "the first page of a batch", pages: 1, retry: "a later time", delay: 60_000 },
  { stop: "the first page of a batch", pages: 1, retry: "the same time", delay: 0 },
  { stop: "the last page of a batch", pages: 2, retry: "a later time", delay: 60_000 },
  { stop: "the last page of a batch", pages: 2, retry: "the same time", delay: 0 },
])(
  "counts the observations of a Worker that stops after $stop, then retries at $retry",
  async ({ pages, delay }) => {
    await uncounted(true, today + 1000);
    const start = today + 120_000;
    const without = await uncounted(false, start, pages, start + delay);
    const flat = start + 120_000;
    const withTiers = await uncounted(true, flat, pages, flat + delay);

    // The check rows lost on the same stop are an older gap and do not depend on tiers.
    expect(without).toMatchObject({ price: 0, check: pages, counter: 0 });
    expect(withTiers).toMatchObject({ price: 0, check: pages, counter: 0 });
    expect(withTiers.observationsWritten).toBe((delay > 0 ? pages + 2 : 2) * OBSERVED);
    expect(withTiers.observation).toBe(0);
  },
);

it("counts observations once when the later counter write fails", async () => {
  await env.DB.exec(
    "CREATE TRIGGER fail_flush BEFORE INSERT ON price_refresh_day WHEN NEW.store_calls > 0 BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END",
  );
  try {
    expect(await uncounted(true, today + 1000)).toMatchObject({
      counter: 0,
      observation: 0,
      observationsWritten: 2 * OBSERVED,
    });
  } finally {
    await env.DB.exec("DROP TRIGGER fail_flush");
  }
});

it("keeps a stopped Worker's observations on the day it read them", async () => {
  const yesterday = today - DAY_MS;
  await deliver(today - 1000, true, meteredDb({}, 2));
  await deliver(today + 1000, true, meteredDb({}));
  expect(await estimate(utcDay(yesterday))).toEqual({
    price: 0,
    check: 0,
    counter: 2,
    observation: 2 * OBSERVED,
  });
  expect(await estimate()).toMatchObject({ counter: 3, observation: 2 * OBSERVED });
});

it("writes no observation or count when the store gate closes during the read", async () => {
  const rows: Record<string, number> = {};
  let reads = 0;
  await deliver(today + 1000, true, meteredDb(rows), () => {
    reads += 1;
    return env.DB.prepare("UPDATE store_canary SET enabled_at = NULL WHERE store = 'xbox'").run();
  });
  expect(reads).toBeGreaterThan(0);
  expect(rows.product_subscription_observation ?? 0).toBe(0);
  expect((await estimate()).observation).toBe(0);
  const { results } = await env.DB.prepare(
    `SELECT 1 FROM product_subscription_observation
     UNION ALL SELECT 1 FROM price_refresh_day WHERE observation_counter_rows > 0`,
  ).all();
  expect(results).toEqual([]);
});

// Only EA pages take a late read, and EA reports no subscriptions today, so this adapter adds one.
const eaWithSubscription: ListingAdapter = {
  ...eaAdapter,
  parseDetail: (...args) => {
    const parsed = eaAdapter.parseDetail!(...args);
    return {
      ...parsed,
      offers: parsed.offers.map((offer) => ({
        ...offer,
        meta: { ...offer.meta, subscriptions: ["EA_PLAY"] },
      })),
    };
  },
};

function readEaGame(prices: Record<string, [string, number]>, at: number, db: D1Database) {
  const region = { code: "us", currency: "USD" };
  return refreshListingEntry(
    { ...env, DB: db },
    eaWithSubscription,
    {
      kind: "price.detail",
      store: "ea",
      region: "us",
      entry: eaDetailRequest("series/game", region),
      sweepAt: today,
    },
    async () =>
      Response.json({
        slug: "game",
        name: "Synthetic game",
        platformDetails: [
          {
            slug: "EA-APP",
            editions: Object.entries(prices).map(([slug, [final, discountPercentage]]) => ({
              slug,
              price: {
                displayTotal: "$19.99",
                displayTotalWithDiscount: final,
                discountPercentage,
                currency: "USD",
              },
            })),
          },
        ],
      }),
    () => at,
  );
}

it.each([
  { end: "finishes", stopAfter: undefined, lostCheckRows: 0, attemptRows: 1 },
  { end: "stops before its counters", stopAfter: 1, lostCheckRows: 1, attemptRows: 0 },
])(
  "counts the check row and the observations of a late read that $end",
  async ({ stopAfter, lostCheckRows, attemptRows }) => {
    // The newer read refuses the zero price of `bad`, so only the late read supplies that edition.
    await readEaGame({ good: ["$4.99", 75], bad: ["$0.00", 0] }, today + 120_000, env.DB);
    const before = await estimate(undefined, "ea");
    const rows: Record<string, number> = {};
    const late = readEaGame(
      { good: ["$19.99", 0], bad: ["$4.99", 75] },
      today + 60_000,
      meteredDb(rows, stopAfter),
    );
    if (stopAfter === undefined) expect(await late).toMatchObject({ changes: 1 });
    else await expect(late).rejects.toThrow("synthetic stop");
    const after = await estimate(undefined, "ea");

    // This read moves the first observation of `good` back and is the first to observe `bad`.
    expect(rows).toMatchObject({ price_check: 1, product_subscription_observation: 2 });
    expect(after.check - before.check).toBe(1 - lostCheckRows);
    expect(after.observation - before.observation).toBe(2);
    expect(after.counter - before.counter).toBe(attemptRows + 1);
    expect(rows.price_refresh_day).toBe(attemptRows + 1);
  },
);
