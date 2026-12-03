import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { HOUR_MS, stateKey } from "../../../src/prices/engine";
import { applyOffers } from "../../../src/prices/refresh";
import type { PricedOffer } from "../../../src/prices/types";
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

function apply(offer: PricedOffer, fetchedAt: number) {
  return applyOffers(env, psnAdapter, {
    region: "us",
    checkKey: "psn:test",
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
    // Product read: member price is new.
    expect((await apply({ ...base, saleEndsAt: null, member }, t0)).changes).toBe(1);
    expect(await stored()).toEqual({ member_program: "PS_PLUS", member_price_minor: 5599, member_price_ends_at: member.endsAt });

    // Grid read: no member price reported, nothing changes.
    expect((await apply(base, t0 + HOUR_MS)).changes).toBe(0);
    expect((await stored())?.member_price_minor).toBe(5599);

    // Member price changes: a real change.
    expect((await apply({ ...base, member: { ...member, priceMinor: 4899 } }, t0 + 2 * HOUR_MS)).changes).toBe(1);

    // Product read without a member price: removed.
    expect((await apply({ ...base, member: null }, t0 + 3 * HOUR_MS)).changes).toBe(1);
    expect(await stored()).toEqual({ member_program: null, member_price_minor: null, member_price_ends_at: null });
    const history = await env.DB.prepare("SELECT COUNT(*) AS n FROM game_price_snapshot WHERE product_id = ?")
      .bind(base.productId)
      .first("n");
    expect(history).toBe(3);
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
    applyOffers(env, psnAdapter, { region: "us", checkKey: "psn:test2", offers: [o], unconfirmedIds: [], rawResponses: [], bodyHash: String(fetchedAt), fetchedAt });
  const member = () => env.DB.prepare("SELECT member_price_minor AS m FROM price_current WHERE product_id = ?").bind(id).first("m");

  it("does not carry a member price over a public sale that undercuts it", async () => {
    await write(offer(6999, { program: "PS_PLUS", priceMinor: 5999, endsAt: null }), at(0));
    expect(await member()).toBe(5999);
    // Public sale to $39.99 with the member amount unknown: $59.99 "member" would be above it.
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
