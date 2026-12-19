import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { HOUR_MS, stateKey } from "../../../src/prices/engine";
import { applyOffers } from "../../../src/prices/refresh";
import type { Offer, PricedOffer } from "../../../src/prices/types";
import { psnAdapter } from "../../../src/stores/psn/adapter";

const t0 = Date.parse("2026-12-02T12:00:00Z");

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const base: PricedOffer = {
  productId: "UP0001-PPSA00001_00-TEST000000000001",
  status: "priced",
  currency: "USD",
  initialMinor: 6999,
  finalMinor: 6999,
  discountPercent: 0,
};

function apply(offer: Offer, fetchedAt: number, checkKey = "psn:test") {
  return applyOffers(env, psnAdapter, {
    region: "us",
    checkKey,
    offers: [offer],
    unconfirmedIds: [],
    rawResponses: [],
    bodyHash: String(fetchedAt),
    fetchedAt,
  });
}

function stored() {
  return env.DB.prepare(
    "SELECT member_program, member_price_minor, member_price_ends_at FROM price_current WHERE product_id = ?",
  )
    .bind(base.productId)
    .first();
}

describe("PS Plus member price in the change key", () => {
  it("leaves keys without a member price unchanged", () => {
    expect(stateKey(base)).toBe("priced|USD|6999|6999|0|");
    expect(stateKey({ ...base, member: null })).toBe(stateKey(base));
  });

  it("stores a member price, keeps it on grid reads, and records its removal", async () => {
    const member = { program: "PS_PLUS", priceMinor: 5599, endsAt: t0 + 72 * HOUR_MS };
    expect((await apply({ ...base, saleEndsAt: null, member }, t0)).changes).toBe(1);
    expect(await stored()).toEqual({
      member_program: "PS_PLUS",
      member_price_minor: 5599,
      member_price_ends_at: member.endsAt,
    });

    expect((await apply(base, t0 + HOUR_MS)).changes).toBe(0);
    expect((await stored())?.member_price_minor).toBe(5599);

    expect(
      (await apply({ ...base, member: { ...member, priceMinor: 4899 } }, t0 + 2 * HOUR_MS)).changes,
    ).toBe(1);

    expect((await apply({ ...base, member: null }, t0 + 3 * HOUR_MS)).changes).toBe(1);
    expect(await stored()).toEqual({
      member_program: null,
      member_price_minor: null,
      member_price_ends_at: null,
    });
    const history = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM game_price_snapshot WHERE product_id = ?",
    )
      .bind(base.productId)
      .first("n");
    expect(history).toBe(3);
  });
});

describe("one sale read from the grid and the product page", () => {
  const us = { code: "us", currency: "USD" };
  const end = t0 + 48 * HOUR_MS;
  const usd = (minor: number) => `$${(minor / 100).toFixed(2)}`;
  // 1379 to 676 is 50.98% off: the grid shows 50 and the product page 51.
  const grid = (id: string, now = 676) => {
    const price = {
      basePrice: "$13.79",
      discountedPrice: usd(now),
      discountText: `-${Math.floor((1 - now / 1379) * 100)}%`,
      isFree: false,
      upsellText: "Save 70%",
      upsellServiceBranding: ["PS_PLUS"],
    };
    const products = [{ id, name: "Test Game", storeDisplayClassification: "FULL_GAME", price }];
    const pageInfo = { offset: 0, size: 1000, totalCount: 1, isLast: true };
    return psnAdapter.parseListing(
      JSON.stringify({ data: { categoryGridRetrieve: { pageInfo, products } } }),
      us,
      psnAdapter.listingPlan(us)[0],
    ).offers[0];
  };
  const page = (id: string) => {
    const cta = (type: string, now: number, percent: number, brand: string) => ({
      type,
      price: {
        basePrice: "$13.79",
        basePriceValue: 1379,
        discountedPrice: usd(now),
        discountedValue: now,
        discountText: `-${percent}%`,
        currencyCode: "USD",
        endTime: String(end),
        isFree: false,
        serviceBranding: [brand],
      },
    });
    const webctas = [
      cta("UPSELL_PS_PLUS_DISCOUNT", 414, 70, "PS_PLUS"),
      cta("ADD_TO_CART", 676, 51, "NONE"),
    ];
    return psnAdapter.parseDetail(
      JSON.stringify({ data: { productRetrieve: { id, name: "Test Game", webctas } } }),
      us,
      psnAdapter.detailRequest(id, us),
    ).offers[0];
  };
  const changes = async (reads: [Offer, number][]) => {
    const counts: number[] = [];
    for (const [offer, at] of reads) counts.push((await apply(offer, at, offer.productId)).changes);
    return counts;
  };
  const endOf = (id: string) =>
    env.DB.prepare("SELECT sale_ends_at FROM price_current WHERE product_id = ?")
      .bind(id)
      .first("sale_ends_at");

  // The product page's member end is judged against the real clock.
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: t0 });
  });
  afterAll(() => {
    vi.useRealTimers();
  });

  it("writes one state for two roundings of the same amounts, in either order", async () => {
    const pageFirst = "UP0001-PPSA00001_00-TESTROUNDING0001";
    expect(
      await changes([
        [page(pageFirst), t0],
        [grid(pageFirst), t0 + 3 * HOUR_MS],
        [page(pageFirst), t0 + 4 * HOUR_MS],
        [grid(pageFirst), t0 + 6 * HOUR_MS],
      ]),
    ).toEqual([1, 0, 0, 0]);
    expect(await endOf(pageFirst)).toBe(end);

    // The page adds the sale end and the member price, so it is a second state.
    const gridFirst = "UP0001-PPSA00001_00-TESTROUNDING0002";
    expect(
      await changes([
        [grid(gridFirst), t0],
        [page(gridFirst), t0 + HOUR_MS],
        [grid(gridFirst), t0 + 3 * HOUR_MS],
      ]),
    ).toEqual([1, 1, 0]);
  });

  it("keeps the end of a stored sale when a read corrects only its percentage", async () => {
    const id = "UP0001-PPSA00001_00-TESTROUNDING0004";
    const stored = { ...(page(id) as PricedOffer), discountPercent: 50 };
    const steps: [Offer, number, number, number | null][] = [
      [stored, t0, 1, end],
      [grid(id), t0 + HOUR_MS, 1, end],
      [page(id), t0 + 2 * HOUR_MS, 0, end],
      [grid(id), end - 1, 0, end],
      [grid(id), end, 1, null],
    ];
    for (const [offer, at, written, endsAt] of steps) {
      expect([await changes([[offer, at]]), await endOf(id)]).toEqual([[written], endsAt]);
    }
  });

  it("still writes a one-cent cut and the passing of the sale end", async () => {
    const id = "UP0001-PPSA00001_00-TESTROUNDING0003";
    expect(
      await changes([
        [page(id), t0],
        [grid(id, 675), t0 + HOUR_MS],
        [page(id), t0 + 2 * HOUR_MS],
        [grid(id), end + HOUR_MS],
        [grid(id), end + 4 * HOUR_MS],
      ]),
    ).toEqual([1, 1, 1, 1, 0]);
    expect(await endOf(id)).toBeNull();
  });
});

describe("member price inheritance guards", () => {
  const id = "UP0001-PPSA00001_00-TEST000000000002";
  const offer = (finalMinor: number, member?: PricedOffer["member"]): PricedOffer => ({
    productId: id,
    status: "priced",
    currency: "USD",
    initialMinor: 6999,
    finalMinor,
    discountPercent: Math.round((1 - finalMinor / 6999) * 100),
    ...(member === undefined ? {} : { member }),
  });
  const at = (h: number) => t0 + 100 * HOUR_MS + h * HOUR_MS;
  const write = (o: PricedOffer, fetchedAt: number) =>
    applyOffers(env, psnAdapter, {
      region: "us",
      checkKey: "psn:test2",
      offers: [o],
      unconfirmedIds: [],
      rawResponses: [],
      bodyHash: String(fetchedAt),
      fetchedAt,
    });
  const member = () =>
    env.DB.prepare("SELECT member_price_minor AS m FROM price_current WHERE product_id = ?")
      .bind(id)
      .first("m");

  it("does not carry a member price over a public sale that undercuts it", async () => {
    await write(offer(6999, { program: "PS_PLUS", priceMinor: 5999, endsAt: null }), at(0));
    expect(await member()).toBe(5999);
    await write(offer(3999), at(1));
    expect(await member()).toBeNull();
  });

  it("does not carry an expired member price", async () => {
    await write(offer(6999, { program: "PS_PLUS", priceMinor: 5999, endsAt: at(3) }), at(2));
    await write(offer(6999), at(4));
    expect(await member()).toBeNull();
  });
});

describe("migration 0011 checks", () => {
  const insert = (program: string | null, minor: number | null, ends: number | null) =>
    env.DB.prepare(
      `INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
         state_key, changed_at, first_seen_at, source_route, fetch_step, api_sellable, source_ref, member_program, member_price_minor, member_price_ends_at)
       VALUES ('psn', ?1, 'us', 'priced', 'USD', 100, 100, 0, 'k', 1, 1, 'store_api', 'direct', 1, 'r', ?2, ?3, ?4)`,
    )
      .bind(`check-${program}-${minor}-${ends}`, program, minor, ends)
      .run();

  it("keep program, amount and end consistent and bounded", async () => {
    await expect(insert("PS_PLUS", 50, null)).resolves.toBeDefined();
    await expect(insert(null, null, null)).resolves.toBeDefined();
    for (const [program, minor, ends] of [
      ["PS_PLUS", null, null],
      [null, 50, null],
      [null, null, 5],
      ["PS_PLUS", -1, null],
      ["PS_PLUS", 10_000_000_001, null],
      ["", 50, null],
      // STRICT tables refuse a fractional amount or time outright.
      ["PS_PLUS", 12.5, null],
      ["PS_PLUS", 50, 1_700_000_000_000.5],
    ] as const) {
      await expect(insert(program, minor, ends)).rejects.toThrow(/CHECK|cannot store REAL/);
    }
  });
});
