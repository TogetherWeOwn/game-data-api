import { createScheduledController } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { HOUR_MS } from "../src/prices/engine";
import { observeSaleWindows } from "../src/prices/observed-sale";
import { applyOffers } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import { call, migrate } from "./helpers";

const hourly = Date.parse("2026-12-10T12:07:00Z");
const opening = Date.parse("2026-12-10T12:35:00Z");
const openSale = {
  cadence_hours: 1,
  observed_sale_window: {
    state: "open",
    opened_at: new Date(opening).toISOString(),
    closed_at: null,
  },
};

function readPrices(fetchedAt, discounted) {
  return applyOffers(env, steamAdapter, {
    region: "us",
    checkKey: "bucket:1",
    bodyHash: String(discounted),
    fetchedAt,
    rawResponses: [],
    unconfirmedIds: [],
    offers: Array.from({ length: 20 }, (_, i) => ({
      productId: String(1000 + i),
      status: "priced",
      currency: "USD",
      initialMinor: 1000,
      finalMinor: i < discounted ? 500 : 1000,
      discountPercent: i < discounted ? 50 : 0,
    })),
  });
}

function runConfirmation(scheduledTime) {
  const controller = createScheduledController({ cron: "*/5 * * * *", scheduledTime });
  return worker.scheduled(controller, env);
}

async function steamCanary() {
  const response = await call("/v1/health");
  expect(response.status).toBe(200);
  return (await response.json()).prices.steam.canary;
}

beforeAll(migrate);
afterEach(() => vi.useRealTimers());

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: opening });
  await env.DB.batch([
    ...[
      "store_discount_sample",
      "store_observed_sale",
      "price_current",
      "game_price_snapshot",
      "price_check",
      "store_canary",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare(`INSERT INTO store_canary
      (store, last_run_at, last_pass_at, enabled_at, streak_started_at, streak_runs, runs, passes)
      VALUES ('steam', ?1, ?1, ?1, ?2, 6, 6, 6)`).bind(hourly - HOUR_MS, hourly - 6 * HOUR_MS),
    // At the usual 10% discount share, only the hourly job takes a sample.
    ...Array.from({ length: 72 }, (_, i) =>
      env.DB.prepare(`INSERT INTO store_discount_sample
        (store, sampled_at, priced, discounted, elevated, in_window)
        VALUES ('steam', ?1, 20, 2, 0, 0)`).bind(hourly - (i + 1) * HOUR_MS),
    ),
  ]);
  await readPrices(hourly - 5 * 60_000, 10);
  await observeSaleWindows(env.DB, hourly);
  await readPrices(hourly + 10 * 60_000, 10);
  await runConfirmation(opening);
  expect(await steamCanary()).toMatchObject(openSale);

  // Let the health cache expire before checking the replay.
  vi.setSystemTime(opening + 5 * 60_000);
  expect((await readPrices(Date.now(), 2)).changes).toBe(8);
});

it("keeps the sale open when the opening confirmation is replayed after prices fall back", async () => {
  await runConfirmation(opening);
  expect(await steamCanary()).toMatchObject(openSale);
});

it("bug 782be5db: a late confirmation cannot close a sale before it opened", async () => {
  await runConfirmation(opening - HOUR_MS);
  expect(await steamCanary()).toMatchObject(openSale);
});
