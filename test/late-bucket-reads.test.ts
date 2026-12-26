import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { adapterFor, bucketOf, HOUR_MS } from "../src/prices/engine";
import { steamCheckKeys } from "../src/prices/heat";
import { refreshBucket } from "../src/prices/refresh";
import type { BatchAdapter } from "../src/prices/types";
import { call, createAccount, migrate } from "./helpers";

type StoreName = "steam" | "xbox";
/** What the store charges for a $40 game, in whole dollars, or an answer that cannot be parsed. */
type Answer = number | "malformed";

let key = "";
beforeAll(async () => {
  await migrate();
  key = (await createAccount({ plan: "internal" })).key;
});

const productId = (store: StoreName, index: number) =>
  store === "steam" ? String(4_000_000 + index) : `9LATE${String(index).padStart(7, "0")}`;

/** The products of one bucket. 101 take two store calls, so the first and last have times of their own. */
function bucketIds(store: StoreName, bucket: number, length = 101): string[] {
  const ids: string[] = [];
  for (let index = 0; ids.length < length; index += 1) {
    const id = productId(store, index);
    if (bucketOf(id) === bucket) ids.push(id);
  }
  return ids;
}

const steamBody = (id: string, price: Answer) => [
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
];
const xboxBody = (ProductId: string, price: Answer) => ({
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
});

/** One bucket read whose store calls answer at `times`. */
async function refresh(
  store: StoreName,
  bucket: number,
  ids: string[],
  times: readonly number[],
  prices: Record<string, Answer>,
) {
  let answers = 0;
  return refreshBucket(
    env,
    adapterFor(store) as BatchAdapter,
    {
      kind: "price.refresh",
      store,
      region: "us",
      bucket,
      productIds: ids,
      scheduledAt: times[0],
    },
    async (url) => {
      answers += 1;
      const asked = new URL(url).searchParams
        .get(store === "steam" ? "appids" : "bigIds")!
        .split(",");
      return Response.json(
        store === "steam"
          ? Object.fromEntries(asked.map((id) => steamBody(id, prices[id] ?? 40)))
          : { Products: asked.map((id) => xboxBody(id, prices[id] ?? 40)) },
      );
    },
    () => times[Math.max(0, answers - 1)],
  );
}

interface Reading {
  at: number;
  price: number;
}

const rows = async (sql: string, ...values: unknown[]) =>
  (
    await env.DB.prepare(sql)
      .bind(...values)
      .all<Reading>()
  ).results;

async function stored(store: StoreName, id: string) {
  const { prices } = await (
    await call(`/v1/prices/${store}/${id}?region=us`, {
      key,
      origin: `https://${crypto.randomUUID()}.test`,
    })
  ).json<{ prices: { price: { finalMinor: number }; checkedAt: string }[] }>();
  return {
    changes: await rows(
      "SELECT observed_at AS at, final_minor / 100 AS price FROM game_price_snapshot WHERE store = ? AND product_id = ? ORDER BY 1",
      store,
      id,
    ),
    points: await rows(
      "SELECT observed_at AS at, final_minor / 100 AS price FROM price_point WHERE store = ? AND product_id = ? ORDER BY 1",
      store,
      id,
    ),
    low: await env.DB.prepare(
      "SELECT low_minor / 100 AS low FROM price_current WHERE store = ? AND product_id = ?",
    )
      .bind(store, id)
      .first<number>("low"),
    price: prices[0].price.finalMinor / 100,
    checkedAt: Date.parse(prices[0].checkedAt),
  };
}

/** The changes a store shows to someone who sees every answer in the order the store gave them. */
const changesOf = (readings: readonly Reading[]) =>
  readings.filter(({ price }, index) => price !== readings[index - 1]?.price);

const numbers = (seed: number) => () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const rest = [...items];
  return items.map(() => rest.splice(Math.floor(random() * rest.length), 1)[0]);
}

let nextBucket = 30;
let exact = 0;
let kept = 0;

describe.each<StoreName>(["steam", "xbox"])("%s bucket reads of two store calls", (store) => {
  it.each(Array.from({ length: 40 }, (_, index) => index + 1))(
    "keep every answer at its own time in any commit order (%i)",
    async (seed) => {
      const random = numbers(seed * 7_919 + (store === "steam" ? 0 : 1));
      const bucket = nextBucket++;
      const ids = bucketIds(store, bucket);
      const ends = [ids[0], ids[100]];
      const start = Date.now() - 23 * HOUR_MS + bucket * (HOUR_MS / 6);
      const pick = <T>(options: readonly T[]) => options[Math.floor(random() * options.length)];
      // Reads begin within the same seconds, or minutes apart. The calls of one read are up to 3 s apart.
      const spread = pick([4_000, 4_000, 600_000]);
      const starts = new Set<number>();
      while (starts.size < 4) starts.add(start + 1 + Math.floor(random() * spread));
      const popular = store === "steam" ? Number(steamCheckKeys(ends[1])[1].split(":")[1]) : bucket;
      const reads = [...starts].map((first, index) => ({
        // A Steam game is also read with the most popular games, in another bucket.
        bucket: index === 3 ? popular : bucket,
        times: [first, first + 1 + Math.floor(random() * 3_000)],
        answers: ends.map(() => pick<Answer>([40, 40, 20, 20, 10, "malformed"])),
      }));
      const seedTimes = [start - 60_000, start - 59_000];
      await refresh(store, bucket, ids, seedTimes, {});
      const commit = (read: (typeof reads)[number]) =>
        refresh(
          store,
          read.bucket,
          ids,
          read.times,
          Object.fromEntries(ends.map((id, index) => [id, read.answers[index]])),
        );
      const order = shuffled(reads, random);
      if (seed % 2 === 0) await Promise.all(order.map(commit));
      else for (const read of order) await commit(read);
      for (const [index, id] of ends.entries()) {
        const readings = [
          { at: seedTimes[index], price: 40 },
          ...reads
            .map(({ times, answers }) => ({ at: times[index], price: answers[index] }))
            .filter((reading): reading is Reading => reading.price !== "malformed")
            .sort((a, b) => a.at - b.at),
        ];
        const found = await stored(store, id);
        const truth = changesOf(readings);
        const last = readings.at(-1)!;
        expect(found, `product ${index}`).toMatchObject({ price: last.price, checkedAt: last.at });
        // Nothing is stored at a time or price the store did not give, and no price is lost.
        for (const row of [...found.changes, ...found.points]) expect(readings).toContainEqual(row);
        for (const change of truth)
          expect([...found.changes, ...found.points].map(({ price }) => price)).toContain(
            change.price,
          );
        // A reading whose order is unknown is kept as a point, which no low counts.
        if (found.points.length > 0) kept += 1;
        else {
          exact += 1;
          expect(found.low, `low of product ${index}`).toBe(
            Math.min(...readings.map(({ price }) => price)),
          );
          expect(found.changes, `history of product ${index}`).toEqual(truth);
        }
      }
    },
  );

  it("place almost every reading in time order", () => {
    expect(exact).toBeGreaterThan(5 * kept);
    exact = kept = 0;
  });
});

it("keeps a late reading as a point when two reads answered at the instant that confirms it", async () => {
  const bucket = 120;
  const ids = bucketIds("steam", bucket);
  const [first, late] = [ids[0], ids[100]];
  const start = Date.now() - 2 * HOUR_MS;
  await refresh("steam", bucket, ids, [start - 60_000, start - 59_000], {});
  // The first read answers `late` at +3000. The next answers another product at +3000 and `late` at +4000.
  await refresh("steam", bucket, ids, [start + 1_000, start + 3_000], {});
  await refresh("steam", bucket, ids, [start + 3_000, start + 4_000], { [first]: 30 });
  await refresh("steam", bucket, ids, [start + 2_400, start + 2_500], { [late]: 20 });
  expect(await stored("steam", late)).toMatchObject({
    changes: [{ at: start - 59_000, price: 40 }],
    points: [{ at: start + 2_500, price: 20 }],
    price: 40,
    checkedAt: start + 4_000,
  });
});
