import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { bucketCheckKey, bucketOf } from "../src/prices/engine";
import { applyOffers } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import { call, createAccount, migrate } from "./helpers";

const us = { code: "us", currency: "USD" };
let key: string;

beforeAll(async () => {
  await migrate();
  ({ key } = await createAccount());
});

function parseSteamGiveaway(finalFormatted: string) {
  const productId = "91005520";
  const body = JSON.stringify({
    [productId]: {
      success: true,
      data: {
        price_overview: {
          currency: "USD",
          initial: 2000,
          final: 0,
          discount_percent: 100,
          initial_formatted: "$20.00",
          final_formatted: finalFormatted,
        },
      },
    },
  });
  return steamAdapter.parseBatch(body, [productId], us);
}

function seedCurrent(productId: string, initial: number, final: number, discount: number) {
  return env.DB.prepare(
    `INSERT INTO price_current
       (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
        state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at,
        low_currency, low_minor, low_since)
     VALUES ('steam', ?1, 'us', 'priced', 'USD', ?2, ?3, ?4, 'test', ?5,
             'store_api', 'direct', 1, 'test', ?5, 'USD', ?3, ?5)`,
  )
    .bind(productId, initial, final, discount, Date.now())
    .run();
}

async function currentPrice(productId: string) {
  const response = await call(`/v1/prices/steam/${productId}?region=us`, { key });
  expect(response.status).toBe(200);
  const { prices } = await response.json<{ prices: unknown[] }>();
  expect(prices).toHaveLength(1);
  return prices[0];
}

it("rejects a Steam giveaway with an unmarked zero", () => {
  expect(parseSteamGiveaway("0.00")).toEqual({
    offers: [],
    rejected: [{ productId: "91005520", reason: "formatted_final_mismatch" }],
  });
});

it.each(["$0.00", "Free"])("accepts a confirmed Steam giveaway displayed as %s", (display) => {
  expect(parseSteamGiveaway(display)).toMatchObject({
    offers: [{ status: "priced", initialMinor: 2000, finalMinor: 0, discountPercent: 100 }],
    rejected: [],
  });
});

it("withholds a stored $20-to-zero price at 99% off", async () => {
  const productId = "91005521";
  await seedCurrent(productId, 2000, 0, 99);
  expect(await currentPrice(productId)).toMatchObject({ status: "no_price", price: null });
});

it("withholds an all-time low above the minor-unit limit", async () => {
  const productId = "91005522";
  const oversized = 11_000_000_000;
  await seedCurrent(productId, oversized, oversized, 0);
  await env.DB.prepare(
    `INSERT INTO game_price_snapshot
       (store, product_id, region, observed_at, status, currency, initial_minor, final_minor,
        discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
     SELECT store, product_id, region, changed_at, status, currency, initial_minor, final_minor,
            discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref
     FROM price_current WHERE store = 'steam' AND product_id = ?`,
  )
    .bind(productId)
    .run();
  expect(await currentPrice(productId)).toMatchObject({
    status: "no_price",
    price: null,
    lows: { allTime: null },
  });
});

it("does not store a $20-to-$19 offer claiming 90% off", async () => {
  const productId = "91005523";
  const result = await applyOffers(env, steamAdapter, {
    region: us.code,
    checkKey: bucketCheckKey(bucketOf(productId)),
    offers: [
      {
        productId,
        status: "priced",
        currency: us.currency,
        initialMinor: 2000,
        finalMinor: 1900,
        discountPercent: 90,
      },
    ],
    unconfirmedIds: [],
    rawResponses: [],
    bodyHash: "invalid-discount",
    fetchedAt: Date.now(),
  });
  const stored = await env.DB.prepare(
    "SELECT final_minor, discount_percent FROM price_current WHERE store = 'steam' AND product_id = ?",
  )
    .bind(productId)
    .first();
  expect(stored).toBeNull();
  expect(result.priceRowsWritten).toBe(0);
});
