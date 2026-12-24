import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { ALERT_DRAIN } from "../src/alerts/outbox";
import type { WorkerEnv } from "../src/env";
import { adapterFor, bucketCheckKey, bucketOf, HOUR_MS } from "../src/prices/engine";
import { steamCheckKeys } from "../src/prices/heat";
import { refreshBucket, type Fetcher } from "../src/prices/refresh";
import type { BatchAdapter } from "../src/prices/types";
import { call, createAccount, migrate } from "./helpers";

const CALL_MS = 1_000;

let key = "";
beforeAll(async () => {
  await migrate();
  key = (await createAccount({ plan: "internal" })).key;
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

/** Refreshes one bucket. The first store call answers at `firstAt`, each later one a second after the one before. */
function refresh(
  store: StoreName,
  bucket: number,
  productIds: string[],
  firstAt: number,
  prices: Record<string, Answer> = {},
  target: WorkerEnv = env,
) {
  let clock = firstAt - CALL_MS;
  const { requested, body } = stores[store];
  const fetcher: Fetcher = async (url) => {
    clock += CALL_MS;
    return Response.json(body(requested(url).map((id) => [id, prices[id] ?? 40])));
  };
  return refreshBucket(
    target,
    adapterFor(store) as BatchAdapter,
    { kind: "price.refresh", store, region: "us", bucket, productIds, scheduledAt: firstAt },
    fetcher,
    () => clock,
  );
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
    expect(await (await env.DATA.get(objects[0].key))!.json()).toMatchObject({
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

describe("a product in the second store call of a bucket", () => {
  const bucket = 11;
  const ids = bucketIds("steam", bucket, 101);
  const product = ids[100];
  const popularBucket = Number(steamCheckKeys(product)[1].slice("bucket:".length));

  it.each([
    ["the same bucket", bucket, 9],
    ["another bucket", popularBucket, 6],
  ])(
    "keeps the price a newer read of %s confirmed when an older read commits after it",
    async (_reader, newerBucket, hoursAgo) => {
      const start = Date.now() - hoursAgo * HOUR_MS;
      await refresh("steam", bucket, ids, start);
      const older = start + HOUR_MS;
      // The reads overlap: the newer one starts before the older one gets its second answer.
      const newer = older + CALL_MS / 2;
      await refresh("steam", newerBucket, ids, newer);
      await refresh("steam", bucket, ids, older, { [product]: 20 });

      const stored = await env.DB.prepare(
        "SELECT final_minor FROM price_current WHERE store = 'steam' AND product_id = ?",
      )
        .bind(product)
        .first("final_minor");
      expect(stored).toBe(4000);
      expect((await served("steam")).get(product)?.checkedAt).toBe(newer + CALL_MS);
    },
  );
});

it("wakes the price alerts for a drop in any store call of a bucket", async () => {
  const ids = bucketIds("xbox", 13, 201);
  const { keyId } = await createAccount({ plan: "business" });
  await env.DB.prepare(
    `INSERT INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id, store, region, currency,
       drop_percent, created_at, verified_at)
     VALUES ('any-call', ?1, 'https://hooks.example.test/', 'secret', 'challenge', '', 'xbox', 'us', 'USD', 1, 0, 0)`,
  )
    .bind(keyId)
    .run();
  const start = Date.now() - 6 * HOUR_MS;
  await refresh("xbox", 13, ids, start);
  for (const [index, dropped] of [ids[0], ids[100], ids[200]].entries()) {
    const sent: unknown[] = [];
    const queue = { send: async (message: unknown) => sent.push(message) };
    await refresh(
      "xbox",
      13,
      ids,
      start + (index + 1) * HOUR_MS,
      { [dropped]: 20 },
      { ...env, PRICE_ALERT_QUEUE: queue as unknown as Queue },
    );
    expect(sent, `call ${index + 1}`).toEqual([{ kind: ALERT_DRAIN }]);
  }
});
