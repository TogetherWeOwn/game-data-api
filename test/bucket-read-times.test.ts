import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ALERT_DRAIN } from "../src/alerts/outbox";
import type { WorkerEnv } from "../src/env";
import { adapterFor, bucketCheckKey, bucketOf, HOUR_MS } from "../src/prices/engine";
import { steamCheckKeys } from "../src/prices/heat";
import { refreshBucket, type Fetcher } from "../src/prices/refresh";
import type { BatchAdapter } from "../src/prices/types";
import { archivedText } from "./archived-text";
import { call, createAccount, migrate } from "./helpers";

const CALL_MS = 1_000;

let key = "";
beforeAll(async () => {
  await migrate();
  key = (await createAccount({ plan: "internal" })).key;
  const { keyId } = await createAccount({ plan: "business" });
  for (const store of Object.keys(stores))
    await env.DB.prepare(
      `INSERT INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id, store, region, currency,
         drop_percent, created_at, verified_at)
       VALUES (?1, ?2, 'https://hooks.example.test/', 'secret', 'challenge', '', ?1, 'us', 'USD', 1, 0, 0)`,
    )
      .bind(store, keyId)
      .run();
});

/** What a synthetic store charges for a $40 game, in whole dollars, or an answer that cannot be parsed. */
type Answer = number | "malformed";

const stores = {
  steam: {
    id: (index: number) => String(3_000_000 + index),
    requested: (url: string) => new URL(url).searchParams.get("appids")!.split(","),
    body: (answers: [string, Answer][]) =>
      Object.fromEntries(
        answers.map(([id, price]) => [
          id,
          {
            success: true,
            data: {
              price_overview:
                price === "malformed"
                  ? price
                  : {
                      currency: "USD",
                      initial: 4000,
                      final: price * 100,
                      discount_percent: 100 - price * 2.5,
                      initial_formatted: price === 40 ? "" : "$40.00",
                      final_formatted: `$${price}.00`,
                    },
            },
          },
        ]),
      ),
  },
  xbox: {
    id: (index: number) => `9TEST${String(index).padStart(7, "0")}`,
    requested: (url: string) => new URL(url).searchParams.get("bigIds")!.split(","),
    body: (answers: [string, Answer][]) => ({
      Products: answers.map(([ProductId, price]) => ({
        ProductId,
        DisplaySkuAvailabilities:
          price === "malformed"
            ? price
            : [
                {
                  Availabilities: [
                    {
                      Actions: ["Browse", "Purchase"],
                      OrderManagementData: {
                        Price: { CurrencyCode: "USD", ListPrice: price, MSRP: 40 },
                      },
                    },
                  ],
                },
              ],
      })),
    }),
  },
};
type StoreName = keyof typeof stores;

/** Product IDs that share one bucket, so that the public price reads accept its confirmations. */
function bucketIds(store: StoreName, bucket: number, length: number): string[] {
  const ids: string[] = [];
  for (let index = 0; ids.length < length; index += 1) {
    const id = stores[store].id(index);
    if (bucketOf(id) === bucket) ids.push(id);
  }
  return ids;
}

/**
 * Refreshes one bucket. The first store call answers at `firstAt`, each later one `callMs` after the one before.
 * Returns the outcome and what it sent to the price-alert queue.
 */
async function refresh(
  store: StoreName,
  bucket: number,
  productIds: string[],
  firstAt: number,
  prices: Record<string, Answer> = {},
  callMs = CALL_MS,
) {
  const alerts: unknown[] = [];
  const queue = { send: async (message: unknown) => alerts.push(message) };
  const target: WorkerEnv = { ...env, PRICE_ALERT_QUEUE: queue as unknown as Queue };
  let clock = firstAt - callMs;
  const { requested, body } = stores[store];
  const fetcher: Fetcher = async (url) => {
    clock += callMs;
    return Response.json(body(requested(url).map((id) => [id, prices[id] ?? 40])));
  };
  const outcome = await refreshBucket(
    target,
    adapterFor(store) as BatchAdapter,
    { kind: "price.refresh", store, region: "us", bucket, productIds, scheduledAt: firstAt },
    fetcher,
    () => clock,
  );
  return { ...outcome, alerts };
}

let limit = 1_000;
async function served(store: StoreName) {
  // The API caches equal reads for a while, so each read here asks for another page size.
  const response = await call(`/v1/prices/${store}?region=us&limit=${limit--}`, { key });
  const { items } = await response.json<{
    items: { productId: string; checkedAt: string; changedAt: string }[];
  }>();
  return new Map(
    items.map((item) => [
      item.productId,
      { checkedAt: Date.parse(item.checkedAt), changedAt: Date.parse(item.changedAt) },
    ]),
  );
}

async function product(store: StoreName, id: string) {
  const response = await call(`/v1/prices/${store}/${id}?region=us`, { key });
  const { prices } = await response.json<{
    prices: { checkedAt: string; price: { finalMinor: number } }[];
  }>();
  return { price: prices[0].price.finalMinor, checkedAt: Date.parse(prices[0].checkedAt) };
}

describe.each(["steam", "xbox"] as const)("a %s bucket read in three store calls", (store) => {
  const bucket = 7;
  const ids = bucketIds(store, bucket, 201);
  // The products at both ends of each call.
  const calls = [
    [ids[0], ids[99]],
    [ids[100], ids[199]],
    [ids[200], ids[200]],
  ];
  const lastSuccess = () =>
    env.DB.prepare(
      "SELECT last_success_at FROM price_check WHERE store = ? AND region = 'us' AND check_key = ?",
    )
      .bind(store, bucketCheckKey(bucket))
      .first("last_success_at");

  it("dates each price by the call that returned it", async () => {
    const changed = Date.now() - 3 * HOUR_MS;
    expect(await refresh(store, bucket, ids, changed)).toMatchObject({
      storeCalls: 3,
      changes: 201,
    });
    let prices = await served(store);
    for (const [index, products] of calls.entries()) {
      const at = changed + index * CALL_MS;
      for (const id of products)
        expect(prices.get(id), `call ${index + 1}`).toEqual({ checkedAt: at, changedAt: at });
    }
    const { results: snapshots } = await env.DB.prepare(
      "SELECT observed_at AS at, COUNT(*) AS products FROM game_price_snapshot WHERE store = ? GROUP BY observed_at ORDER BY observed_at",
    )
      .bind(store)
      .all();
    expect(snapshots).toEqual([
      { at: changed, products: 100 },
      { at: changed + CALL_MS, products: 100 },
      { at: changed + 2 * CALL_MS, products: 1 },
    ]);
    expect(await lastSuccess()).toBe(changed);
    const { objects } = await env.DATA.list({ prefix: `history/${store}/` });
    expect(objects).toHaveLength(1);
    expect(JSON.parse(await archivedText(objects[0].key))).toMatchObject({
      fetchedAt: changed,
      readAt: {
        [ids[0]]: changed,
        [ids[100]]: changed + CALL_MS,
        [ids[200]]: changed + 2 * CALL_MS,
      },
    });

    const confirmed = changed + HOUR_MS;
    expect(await refresh(store, bucket, ids, confirmed, { [ids[1]]: "malformed" })).toMatchObject({
      changes: 0,
      rejected: 1,
    });
    prices = await served(store);
    for (const [index, products] of calls.entries()) {
      for (const id of products)
        expect(prices.get(id), `call ${index + 1}`).toEqual({
          checkedAt: confirmed + index * CALL_MS,
          changedAt: changed + index * CALL_MS,
        });
    }
    // The second read gave no usable price for this one, so it keeps the time of the first.
    expect(prices.get(ids[1])).toEqual({ checkedAt: changed, changedAt: changed });
    expect(await lastSuccess()).toBe(confirmed);
  });
});

describe.each(["steam", "xbox"] as const)("%s reads of one bucket that overlap", (store) => {
  // When the two store calls of each read were answered, in ms after one moment. The read that asks first ends last.
  const answered = { A: [0, 3_000], B: [500, 1_500], C: [250, 1_750] };
  type Read = keyof typeof answered;
  const orders: Read[][] = [
    ["A", "B", "C"],
    ["A", "C", "B"],
    ["B", "A", "C"],
    ["B", "C", "A"],
    ["C", "A", "B"],
    ["C", "B", "A"],
  ];
  const nextBucket = (() => {
    let bucket = 20;
    return () => bucket++;
  })();

  const price = (id: string) =>
    env.DB.prepare(
      "SELECT final_minor FROM price_current WHERE store = ? AND region = 'us' AND product_id = ?",
    )
      .bind(store, id)
      .first<number>("final_minor");
  const check = (bucket: number) =>
    env.DB.prepare(
      "SELECT last_success_at, checked_at, confirmed_count FROM price_check WHERE store = ? AND region = 'us' AND check_key = ?",
    )
      .bind(store, bucketCheckKey(bucket))
      .first();

  // Each read's answers for a product of its first call and one of its second call. All others cost $40.
  it.each<[string, Partial<Record<Read, [Answer, Answer]>>]>([
    ["every read finds the same price", {}],
    ["only a superseded read finds another price", { C: [20, 20] }],
    ["the latest answers bring a new price", { A: [40, 20], B: [20, 40] }],
    [
      "the latest answers cannot be parsed",
      { A: [40, "malformed"], B: ["malformed", 40], C: [20, 20] },
    ],
    ["a whole read cannot be parsed for them", { B: ["malformed", "malformed"], C: [20, 20] }],
    ["a superseded read cannot be parsed for them", { A: [20, 20], C: ["malformed", "malformed"] }],
  ])("serve each product's latest answer in any commit order when %s", async (_case, answers) => {
    for (const order of orders) {
      const bucket = nextBucket();
      const ids = bucketIds(store, bucket, 101);
      const ends = [ids[0], ids[100]];
      // Alerts are looked up by region and time, so no two orders share a time.
      const start = Date.now() - bucket * 5 * 60_000;
      await refresh(store, bucket, ids, start - 60_000);
      for (const read of order) {
        const [first, last] = answered[read];
        const [firstPrice, lastPrice] = answers[read] ?? [40, 40];
        const before = await Promise.all(ends.map(price));
        const { alerts } = await refresh(
          store,
          bucket,
          ids,
          start + first,
          { [ends[0]]: firstPrice, [ends[1]]: lastPrice },
          last - first,
        );
        const after = await Promise.all(ends.map(price));
        const dropped = after.some((minor, index) => minor! < before[index]!);
        expect(alerts, `alerts of ${read} in ${order}`).toEqual(
          dropped ? [{ kind: ALERT_DRAIN }] : [],
        );
      }

      for (const [index, id] of ends.entries()) {
        const valid = order
          .map((read) => ({
            at: start + answered[read][index],
            answer: (answers[read] ?? [40, 40])[index],
          }))
          .filter(({ answer }) => answer !== "malformed")
          .map(({ at, answer }) => ({ at, price: Number(answer) * 100 }))
          .sort((a, b) => b.at - a.at);
        expect(await product(store, id), `call ${index + 1} in ${order}`).toEqual({
          price: valid[0].price,
          checkedAt: valid[0].at,
        });
        const { results: snapshots } = await env.DB.prepare(
          "SELECT observed_at AS at, final_minor AS price FROM game_price_snapshot WHERE store = ? AND product_id = ? ORDER BY observed_at",
        )
          .bind(store, id)
          .all<{ at: number; price: number }>();
        const [seed, ...changes] = snapshots;
        expect(seed.price).toBe(4000);
        for (const change of changes) expect(valid).toContainEqual(change);
        expect(snapshots.at(-1)!.price).toBe(valid[0].price);
      }
      // The oldest confirmation is B's first answer, the newest is A's last one.
      expect(await check(bucket), `check after ${order}`).toEqual({
        last_success_at: start + 500,
        checked_at: start + 3_000,
        confirmed_count: 101,
      });
    }
  });

  it("keep a later confirmation of a product that the next read does not ask for", async () => {
    const bucket = nextBucket();
    const ids = bucketIds(store, bucket, 101);
    const last = ids[100];
    const start = Date.now() - HOUR_MS;
    await refresh(store, bucket, ids, start - HOUR_MS);
    await refresh(store, bucket, ids, start, {}, 3_000);
    await refresh(store, bucket, ids.slice(0, 100), start + 500);
    await refresh(store, bucket, ids, start + 250, { [last]: 20 }, 1_500);
    expect(await product(store, last)).toEqual({ price: 4000, checkedAt: start + 3_000 });
    // A read that does not overlap still drops products that left the bucket.
    await refresh(store, bucket, ids.slice(0, 100), start + 60_000);
    expect(await check(bucket)).toMatchObject({ confirmed_count: 100 });
  });
});

it("keeps the price a newer read of another bucket confirmed when an older read commits after it", async () => {
  const bucket = 11;
  const ids = bucketIds("steam", bucket, 101);
  const last = ids[100];
  const popularBucket = Number(steamCheckKeys(last)[1].slice("bucket:".length));
  const start = Date.now() - 6 * HOUR_MS;
  await refresh("steam", bucket, ids, start);
  const older = start + HOUR_MS;
  // The reads overlap: the newer one starts before the older one gets its second answer.
  const newer = older + CALL_MS / 2;
  await refresh("steam", popularBucket, ids, newer);
  await refresh("steam", bucket, ids, older, { [last]: 20 });

  expect(await product("steam", last)).toEqual({ price: 4000, checkedAt: newer + CALL_MS });
});

it("records a late reading at the time of the store call that returned it", async () => {
  const bucket = 15;
  const ids = bucketIds("steam", bucket, 101);
  const last = ids[100];
  const popularBucket = Number(steamCheckKeys(last)[1].slice("bucket:".length));
  const start = Date.now() - 6 * HOUR_MS;
  await refresh("steam", bucket, ids, start);
  // The popular bucket's newer read commits before the daily bucket's older one.
  await refresh("steam", popularBucket, ids, start + 2 * HOUR_MS, { [last]: 30 });
  const batch = vi.spyOn(env.DB, "batch");
  await refresh("steam", bucket, ids, start + HOUR_MS, { [last]: 20 });
  const batches = await Promise.allSettled(batch.mock.results.map(({ value }) => value));
  batch.mockRestore();
  const statements = batches.flatMap((done) =>
    done.status === "fulfilled" ? (done.value as D1Result[]) : [],
  );
  // The popular bucket confirmed all 101 products later, but only one of them needs a decision.
  expect(statements.length).toBeLessThan(20);
  expect(statements.reduce((rows, { meta }) => rows + meta.rows_read, 0)).toBeLessThan(2_000);

  const { results } = await env.DB.prepare(
    "SELECT observed_at - ?1 AS after, final_minor AS price FROM game_price_snapshot WHERE store = 'steam' AND product_id = ?2 ORDER BY observed_at",
  )
    .bind(start + CALL_MS, last)
    .all();
  expect(results).toEqual([
    { after: 0, price: 4000 },
    { after: HOUR_MS, price: 2000 },
    { after: 2 * HOUR_MS, price: 3000 },
  ]);
  expect(await product("steam", last)).toEqual({
    price: 3000,
    checkedAt: start + 2 * HOUR_MS + CALL_MS,
  });
  const low = await env.DB.prepare(
    "SELECT low_minor, low_since FROM price_current WHERE store = 'steam' AND product_id = ?",
  )
    .bind(last)
    .first();
  expect(low).toEqual({ low_minor: 2000, low_since: start + HOUR_MS + CALL_MS });
});

it("wakes the price alerts for a drop in any store call of a bucket", async () => {
  const ids = bucketIds("xbox", 13, 201);
  const start = Date.now() - 6 * HOUR_MS;
  await refresh("xbox", 13, ids, start);
  for (const [index, dropped] of [ids[0], ids[100], ids[200]].entries()) {
    const at = start + (index + 1) * HOUR_MS;
    const { alerts } = await refresh("xbox", 13, ids, at, { [dropped]: 20 });
    expect(alerts, `call ${index + 1}`).toEqual([{ kind: ALERT_DRAIN }]);
  }
});
