import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { bucketOf, DAY_MS, HOUR_MS } from "../src/prices/engine";
import { dueSteamHeatMessages, steamCheckKeys } from "../src/prices/heat";
import { readCurrentPrices } from "../src/prices/read";
import { applyOffers, refreshBucket } from "../src/prices/refresh";
import { dueBucketMessages } from "../src/prices/scheduler";
import { steamAdapter } from "../src/prices/steam";
import type { PricedOffer } from "../src/prices/types";
import { call, createAccount, migrate } from "./helpers";

beforeAll(migrate);

const t0 = Date.parse("2026-12-04T00:07:00Z");
const priced = (productId: string, extra?: Partial<PricedOffer>): PricedOffer => ({
  productId,
  status: "priced",
  currency: "USD",
  initialMinor: 1000,
  finalMinor: 1000,
  discountPercent: 0,
  ...extra,
});

it("keeps Xbox full batch reads at six-hour intervals", () => {
  const productIds = ["9NBLGGH4NNS1", "9P1RVG09S4LF"];
  const manifest = {
    store: "xbox",
    generatedAt: t0,
    firstGeneratedAt: t0,
    productIds,
    sources: [],
  };
  const hoursByProduct = new Map(productIds.map((id) => [id, [] as number[]]));
  for (let hour = 0; hour < 24; hour += 1) {
    for (const message of dueBucketMessages(manifest, ["us"], t0 + hour * HOUR_MS)) {
      for (const id of message.productIds) hoursByProduct.get(id)?.push(hour);
    }
  }
  for (const [id, hours] of hoursByProduct) {
    expect(hours).toEqual([0, 6, 12, 18].map((offset) => (bucketOf(id) % 6) + offset));
  }
});

it("keeps daily coverage and schedules popularity and sales at their own cadence", async () => {
  const productIds = Array.from({ length: 5_106 }, (_, index) => String(1_000_000 + index));
  const [hot, warm, cold, sale, ending, later, expired, promoted] = [
    0, 1000, 5100, 5101, 5102, 5103, 5104, 5105,
  ].map((i) => productIds[i]);
  const manifest = {
    store: "steam",
    generatedAt: t0,
    firstGeneratedAt: t0,
    productIds,
    sources: [],
  };
  await env.DB.prepare("INSERT INTO global_app (appid, sampled_at, peak_24h) VALUES (?1, ?2, 10)")
    .bind(Number(promoted), t0)
    .run();
  await applyOffers(env, steamAdapter, {
    region: "gb",
    checkKey: "fixture",
    unconfirmedIds: [],
    fetchedAt: t0,
    bodyHash: "fixture",
    rawResponses: [],
    offers: [
      priced(sale, { currency: "GBP", finalMinor: 500, discountPercent: 50 }),
      priced(ending, { currency: "GBP", saleEndsAt: t0 + 48 * HOUR_MS }),
      priced(later, { currency: "GBP", saleEndsAt: t0 + 72 * HOUR_MS }),
      priced(expired, { currency: "GBP", saleEndsAt: t0 - HOUR_MS }),
    ],
  });
  const scheduled = new Map<string, number[]>();
  for (let hour = 0; hour < 24; hour += 1) {
    const now = t0 + hour * HOUR_MS;
    const { messages } = await dueSteamHeatMessages(env.DB, productIds, ["us", "gb"], now);
    const daily = dueBucketMessages(manifest, ["us", "gb"], now);
    const seen = new Set<string>();
    for (const msg of [...daily, ...messages]) {
      for (const id of msg.productIds) {
        const key = `${msg.region}:${id}`;
        if (seen.has(key)) throw new Error(`Duplicate refresh for ${key} at hour ${hour}`);
        seen.add(key);
        if (!steamCheckKeys(id).includes(`bucket:${msg.bucket}`))
          throw new Error(`Unreadable refresh for ${key}`);
        const slots = scheduled.get(key) ?? [];
        slots.push(hour);
        scheduled.set(key, slots);
      }
    }
  }
  expect(scheduled.size).toBe(2 * productIds.length);
  const hours = (id: string, interval: number) =>
    Array.from({ length: 24 / interval }, (_, i) => (bucketOf(id) % interval) + i * interval);
  for (const region of ["us", "gb"]) {
    for (const id of [hot, sale, ending, promoted])
      expect(scheduled.get(`${region}:${id}`)).toEqual(hours(id, 4));
    expect(scheduled.get(`${region}:${warm}`)).toEqual(hours(warm, 12));
    for (const id of [cold, later, expired])
      expect(scheduled.get(`${region}:${id}`)).toEqual(hours(id, 24));
  }
  const promotedSlot = (bucketOf(promoted) + 4) % 24;
  const after = await dueSteamHeatMessages(
    env.DB,
    productIds,
    ["us"],
    t0 + DAY_MS + (24 + promotedSlot) * HOUR_MS,
  );
  expect(after.messages.flatMap((message) => message.productIds)).not.toContain(promoted);
});

it("reads legacy and heat confirmations and keeps an unchanged heat read current over an older price", async () => {
  const id = "9990001";
  const dailyBucket = bucketOf(id);
  const heatBucket = Number(steamCheckKeys(id)[1].split(":")[1]);
  const fetchPrice = (final: number) => async () =>
    Response.json({
      [id]: {
        success: true,
        data: {
          price_overview: {
            currency: "USD",
            initial: 1000,
            final,
            discount_percent: 100 - final / 10,
            final_formatted: final === 1000 ? "$10.00" : "$5.00",
          },
        },
      },
    });
  const run = (bucket: number, at: number, final: number) =>
    refreshBucket(
      env,
      steamAdapter,
      {
        kind: "price.refresh",
        store: "steam",
        region: "us",
        bucket,
        productIds: [id],
        scheduledAt: at,
      },
      fetchPrice(final),
      () => at,
    );
  const read = async (now: number) =>
    (await readCurrentPrices(env, steamAdapter, [id], ["us"], now)).get(id)?.[0];

  await run(dailyBucket, t0, 1000);
  expect(await read(t0)).toMatchObject({
    price: { finalMinor: 1000 },
    checkedAt: new Date(t0).toISOString(),
  });
  await run(heatBucket, t0 + 4 * HOUR_MS, 1000);
  const late = await run(dailyBucket, t0 + HOUR_MS, 500);
  expect(late.changes).toBe(2);
  expect(await read(t0 + 4 * HOUR_MS)).toMatchObject({
    price: { finalMinor: 1000 },
    checkedAt: new Date(t0 + 4 * HOUR_MS).toISOString(),
  });
  const { key } = await createAccount();
  const response = await call(`/v1/prices/steam?region=us&after=9990000&limit=1`, { key });
  expect(response.status).toBe(200);
  expect(
    (await response.json<{ items: { productId: string; checkedAt: string }[] }>()).items[0],
  ).toMatchObject({
    productId: id,
    checkedAt: new Date(t0 + 4 * HOUR_MS).toISOString(),
  });
});
