import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { MAX_MINOR } from "../src/prices/money";
import { readCurrentPrices } from "../src/prices/read";
import { applyOffers } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import { call, createAccount, migrate } from "./helpers";
import { DAY_MS } from "../src/prices/engine";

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

it("excludes malformed saved observations from current, rolling and historical lows", async () => {
  const at = Date.now() - DAY_MS;
  const { key } = await createAccount({ plan: "pro" });
  await env.DB.prepare(`INSERT INTO price_sale_event (id, store, starts_at, ends_at)
    VALUES ('validation-fixture', 'steam', ?1, ?2)`)
    .bind(at - DAY_MS, at + DAY_MS)
    .run();
  const snapshots = [
    { id: "771011", initial: 2000, final: 0, discount: 99, expected: 1500 },
    { id: "771012", initial: 2000, final: 500, discount: 5, expected: 1500 },
    { id: "771013", initial: 0, final: 0, discount: 100, expected: 1500 },
    { id: "771014", initial: 2000, final: 0, discount: 100, expected: 0 },
    { id: "771015", initial: 0, final: 0, discount: 0, expected: 0 },
    { id: "771016", initial: MAX_MINOR + 1, final: MAX_MINOR + 1, discount: 0, expected: null },
    { id: "771017", initial: 2000, final: 0, discount: 99, expected: 1500, invalidCurrent: true },
  ];

  for (const { id, initial, final, discount, expected, invalidCurrent } of snapshots) {
    const observation = env.DB.prepare(`INSERT INTO game_price_snapshot
      (store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent,
       state_key, source_route, fetch_step, api_sellable, source_ref)
      VALUES ('steam', ?1, 'us', ?2, 'priced', 'USD', ?3, ?4, ?5, 'fixture', 'store_api', 'direct', 1, 'fixture')`);
    const validAt = invalidCurrent ? at - 1000 : at + 1000;
    const validCurrent = expected === 1500 && !invalidCurrent;
    const changedAt = validCurrent ? validAt : at;
    await env.DB.batch([
      ...(invalidCurrent ? [observation.bind(id, validAt, 2000, 1500, 25)] : []),
      observation.bind(id, at, initial, final, discount),
      ...(validCurrent ? [observation.bind(id, validAt, 2000, 1500, 25)] : []),
      env.DB.prepare(`INSERT INTO price_current
        (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent, state_key,
         changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at, low_currency, low_minor, low_since)
        VALUES ('steam', ?1, 'us', 'priced', 'USD', ?2, ?3, ?4, 'fixture', ?5,
          'store_api', 'direct', 1, 'fixture', ?6, 'USD', ?7, ?8)`).bind(
        id,
        validCurrent ? 2000 : initial,
        validCurrent ? 1500 : final,
        validCurrent ? 25 : discount,
        changedAt,
        Math.min(at, changedAt, expected === 1500 ? validAt : at),
        final,
        at,
      ),
    ]);
    const read = (await readCurrentPrices(env, steamAdapter, [id], ["us"], Date.now())).get(
      id,
    )?.[0];
    if (invalidCurrent) expect(read).toMatchObject({ status: "no_price", price: null });
    const low = expected === null ? null : { finalMinor: expected };
    if (invalidCurrent) expect(read?.lows?.allTime?.since).toBe(new Date(validAt).toISOString());
    expect(read?.lows).toMatchObject({ allTime: low, months3: low, months12: low });

    const path = `/v1/prices/steam/${id}`;
    const history = await call(`${path}/history?region=us`, { key });
    expect(history.status).toBe(200);
    expect(await history.json()).toMatchObject({
      changes: expect.arrayContaining([
        expect.objectContaining({
          observedAt: new Date(at).toISOString(),
          status: expected === 0 ? "priced" : "no_price",
          price:
            expected === 0
              ? expect.objectContaining({ finalMinor: 0, discountPercent: discount })
              : null,
        }),
      ]),
    });
    const historical = await call(`${path}/lows?region=us&event=validation-fixture`, { key });
    expect(historical.status).toBe(200);
    expect(await historical.json()).toMatchObject({
      currencies:
        expected === null
          ? []
          : [
              {
                allTime: low,
                days90: low,
                saleEvent: { low: initial === 0 && expected === 0 ? null : low },
              },
            ],
    });
    expect(
      await env.DB.prepare(`SELECT final_minor FROM game_price_snapshot
      WHERE store = 'steam' AND product_id = ?1 AND region = 'us' AND observed_at = ?2`)
        .bind(id, at)
        .first("final_minor"),
    ).toBe(final);
  }
});

it("does not use an affiliate-only observation to reconstruct public current lows", async () => {
  const product = "771018";
  const first = Date.now() - 3_600_000;
  const snapshot = env.DB.prepare(`INSERT INTO game_price_snapshot
    (store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent,
     state_key, source_route, fetch_step, api_sellable, source_ref)
    VALUES ('steam', ?1, 'us', ?2, 'priced', 'USD', 2000, ?3, ?4, 'fixture', ?5, 'direct', 1, 'fixture')`);
  await env.DB.batch([
    snapshot.bind(product, first, 1000, 50, "affiliate_feed"),
    snapshot.bind(product, first + 1000, 0, 99, "store_api"),
    snapshot.bind(product, first + 2000, 1500, 25, "store_api"),
    env.DB.prepare(`INSERT INTO price_current
      (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
       state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at,
       low_currency, low_minor, low_since)
      VALUES ('steam', ?1, 'us', 'priced', 'USD', 2000, 1500, 25, 'fixture', ?2, 'store_api',
        'direct', 1, 'fixture', ?3, 'USD', 0, ?4)`).bind(
      product,
      first + 2000,
      first,
      first + 1000,
    ),
  ]);

  for (const [view, amount] of [
    ["withhold", 1500],
    ["omit", 1500],
    ["serve", 1000],
  ] as const) {
    const prices = await readCurrentPrices(env, steamAdapter, [product], ["us"], Date.now(), view);
    expect(prices.get(product)?.[0].lows?.allTime).toMatchObject({ finalMinor: amount });
  }
});

it("fills the requested deals page from valid offers in the bounded candidate scan", async () => {
  const at = Date.now();
  const current = env.DB.prepare(`INSERT INTO price_current
    (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
     state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at)
    VALUES ('gog', ?1, 'us', 'priced', 'USD', 2000, ?2, ?3, 'fixture', ?4,
      'store_api', 'direct', 1, 'fixture', ?4)`);
  await env.DB.batch([current.bind("771019", 0, 99, at), current.bind("771020", 1500, 25, at)]);
  const { key } = await createAccount({ plan: "pro" });
  const response = await call("/v1/deals?store=gog&region=us&limit=1", { key });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ items: [{ productId: "771020" }] });
});
