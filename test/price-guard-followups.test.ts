import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { MAX_MINOR } from "../src/prices/money";
import { readCurrentPrices } from "../src/prices/read";
import { applyOffers } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import { migrate } from "./helpers";

beforeAll(migrate);

const now = Date.parse("2026-12-28T15:00:00Z");
const us = { code: "us", currency: "USD" };
const steamOffer = {
  productId: "771001",
  status: "priced" as const,
  currency: "USD",
  initialMinor: 2000,
  finalMinor: 1900,
  discountPercent: 5,
};

it("requires a Steam zero to carry its currency mark or a Free label", () => {
  const parse = (formatted: string) =>
    steamAdapter.parseBatch(
      JSON.stringify({
        "771001": {
          success: true,
          data: {
            price_overview: {
              currency: "USD",
              initial: 2000,
              final: 0,
              discount_percent: 100,
              initial_formatted: "$20.00",
              final_formatted: formatted,
            },
          },
        },
      }),
      ["771001"],
      us,
    );
  expect(parse("$0.00").offers).toMatchObject([{ finalMinor: 0, discountPercent: 100 }]);
  expect(parse("Free").offers).toMatchObject([{ finalMinor: 0, discountPercent: 100 }]);
  expect(parse("0.00").rejected).toEqual([
    { productId: "771001", reason: "formatted_final_mismatch" },
  ]);
});

it("does not write a paid offer with a discount far outside rounding tolerance", async () => {
  const result = await applyOffers(env, steamAdapter, {
    region: us.code,
    checkKey: "steam:guard-followups",
    fetchedAt: now,
    offers: [
      { ...steamOffer, discountPercent: 90 },
      { ...steamOffer, productId: "771002" },
    ],
    unconfirmedIds: [],
    rawResponses: [],
    bodyHash: "guard-followups",
  });
  expect(result.changedProductIds).toEqual(["771002"]);
});

async function storedPrice(productId: string, finalMinor: number, discount: number, low: number) {
  await env.DB.prepare(`INSERT INTO price_current
    (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
     state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at,
     low_currency, low_minor, low_since)
    VALUES ('steam', ?1, 'us', 'priced', 'USD', 2000, ?2, ?3, 'fixture', ?4,
     'store_api', 'direct', 1, 'fixture', ?4, 'USD', ?5, ?4)`)
    .bind(productId, finalMinor, discount, now, low)
    .run();
  await env.DB.prepare(`INSERT INTO game_price_snapshot
    (store, product_id, region, observed_at, status, currency, initial_minor, final_minor,
     discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
    VALUES ('steam', ?1, 'us', ?4, 'priced', 'USD', 2000, ?2, ?3, 'fixture', 'store_api', 'direct', 1, 'fixture')`)
    .bind(productId, finalMinor, discount, now)
    .run();
  return (await readCurrentPrices(env, steamAdapter, [productId], [us.code], now)).get(
    productId,
  )?.[0];
}

it("withholds a stored zero that does not have a full discount", async () => {
  expect(await storedPrice("771003", 0, 99, 2000)).toMatchObject({
    status: "no_price",
    price: null,
  });
  expect(await storedPrice("771004", 0, 100, 0)).toMatchObject({
    status: "priced",
    price: { finalMinor: 0, discountPercent: 100 },
    lows: { allTime: { finalMinor: 0 } },
  });
});

it("withholds an oversized stored all-time low while preserving a valid current price", async () => {
  expect(await storedPrice("771005", 1900, 5, MAX_MINOR + 1_000_000_000)).toMatchObject({
    status: "priced",
    price: { finalMinor: 1900 },
    lows: { allTime: null },
  });
});
