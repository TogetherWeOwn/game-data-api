import { env } from "cloudflare:workers";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import page from "../docs/expired-offer-example.md?raw";
import { applyOffers } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import { call, createAccount, migrate } from "./helpers";

const [beforeEnd, atEnd, afterRead, unconfirmed] = [
  ...page.matchAll(/```json\n([\s\S]*?)```/g),
].map(([, json]) => JSON.parse(json) as unknown);
const DATED = "409810001";
const UNDATED = "409810002";
const SALE = { finalMinor: 1999, discountPercent: 50 };
let key = "";

async function saveOffers(
  at: string,
  offers: { productId: string; finalMinor: number; discountPercent: number; saleEndsAt?: number }[],
) {
  vi.setSystemTime(at);
  await applyOffers(env, steamAdapter, {
    region: "us",
    checkKey: "expired-offer-example",
    bodyHash: `expired-offer-example-${Date.parse(at)}`,
    fetchedAt: Date.parse(at),
    unconfirmedIds: [],
    rawResponses: [],
    offers: offers.map((offer) => ({
      status: "priced" as const,
      currency: "USD",
      initialMinor: 3999,
      ...offer,
    })),
  });
}

async function get<T>(path: string): Promise<T> {
  const response = await call(path, { key });
  expect(response.status, path).toBe(200);
  return response.json<T>();
}

async function lookup(at: string, productId: string) {
  vi.setSystemTime(at);
  const path = `/v1/prices/steam/${productId}`;
  const { prices } = await get<{ prices: Record<string, unknown>[] }>(`${path}?region=us`);
  const { changes } = await get<{
    changes: { observedAt: string; price: { finalMinor: number }; saleEndsAt: string | null }[];
  }>(`${path}/history?region=us&limit=1`);
  const { status, price, changedAt, checkedAt } = prices[0];
  const change = changes.at(0);
  return {
    current: { status, price, changedAt, checkedAt },
    latestChange: {
      observedAt: change?.observedAt ?? null,
      finalMinor: change?.price.finalMinor ?? null,
      saleEndsAt: change?.saleEndsAt ?? null,
    },
  };
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime("2026-12-01T12:00:00.000Z");
  await migrate();
  key = (await createAccount()).key;
  await saveOffers("2026-12-01T12:00:00.000Z", [
    { productId: DATED, ...SALE, saleEndsAt: Date.parse("2026-12-03T18:00:00.000Z") },
    { productId: UNDATED, ...SALE },
  ]);
});
afterAll(() => {
  vi.useRealTimers();
});

it("returns the documented results when a reader repeats the lookup across a sale end", async () => {
  expect(await lookup("2026-12-03T17:59:59.999Z", DATED)).toEqual(beforeEnd);
  expect(await lookup("2026-12-03T18:00:00.000Z", DATED)).toEqual(atEnd);
  await saveOffers("2026-12-03T19:00:00.000Z", [
    { productId: DATED, finalMinor: 3999, discountPercent: 0 },
  ]);
  expect(await lookup("2026-12-03T19:00:00.000Z", DATED)).toEqual(afterRead);
});

it("shows an unconfirmed offer as stale without a sale end", async () => {
  expect(await lookup("2026-12-04T12:00:00.000Z", UNDATED)).toMatchObject({
    current: { status: "priced" },
  });
  expect(await lookup("2026-12-04T12:00:00.001Z", UNDATED)).toEqual(unconfirmed);
});

it("hides the reason once the change is older than the Free history", async () => {
  expect(await lookup("2026-12-08T12:00:00.001Z", UNDATED)).toMatchObject({
    current: { status: "stale" },
    latestChange: { observedAt: null, finalMinor: null, saleEndsAt: null },
  });
});
