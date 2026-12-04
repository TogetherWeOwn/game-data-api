import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { call, createAccount, migrate } from "./helpers";
import { bucketCheckKey, bucketOf, DAY_MS, HOUR_MS, STALE_AFTER_MS } from "../src/prices/engine";
import { WINDOWS } from "../src/prices/lows";
import { BATCH_IDS_MAX, priceHandlers } from "../src/prices/read";

let apiKey = "";
const get = (path: string) => call(path, { key: apiKey });
const now = Date.now();

interface Change {
  at: number;
  initial: number;
  final: number;
}

/** Records a product's price changes in one region, ending in its current row. */
async function track(productId: string, region: string, currency: string, changes: Change[], store = "steam") {
  const statements = changes.map((change) =>
    env.DB.prepare(
      `INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
         final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
       VALUES (?9, ?1, ?2, ?3, 'priced', ?4, ?5, ?6, ?7, ?8, 'store_api', 'direct', 1, 'test')`,
    ).bind(productId, region, change.at, currency, change.initial, change.final, Math.round(100 - (change.final * 100) / change.initial), `${change.initial}:${change.final}`, store),
  );
  const last = changes[changes.length - 1];
  const low = changes.reduce((min, change) => (change.final < min.final ? change : min), changes[0]);
  statements.push(
    env.DB.prepare(
      `INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor,
         discount_percent, state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at,
         low_currency, low_minor, low_since)
       VALUES (?12, ?1, ?2, 'priced', ?3, ?4, ?5, ?6, ?7, ?8, 'store_api', 'direct', 1, 'test', ?9, ?3, ?10, ?11)`,
    ).bind(
      productId,
      region,
      currency,
      last.initial,
      last.final,
      Math.round(100 - (last.final * 100) / last.initial),
      `${last.initial}:${last.final}`,
      last.at,
      changes[0].at,
      low.final,
      low.at,
      store,
    ),
  );
  await env.DB.batch(statements);
}

/** A check row (bucket or listing page) that confirmed `confirmed` products at the given times. */
async function check(store: string, region: string, checkKey: string, confirmed: Record<string, number>) {
  await env.DB.prepare(
    `INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, confirmed, confirmed_count)
     VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6)`,
  )
    .bind(store, region, checkKey, now, JSON.stringify(confirmed), Object.keys(confirmed).length)
    .run();
}

/** Calls the list handler with a DB that records each batch's statement count and rows read. */
async function handled(path: string) {
  const batches: { statements: number; rowsRead: number[] }[] = [];
  const other: string[] = [];
  const recording = new Proxy(env.DB, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          const results = await target.batch(statements);
          batches.push({ statements: statements.length, rowsRead: results.map((result) => result.meta.rows_read) });
          return results;
        };
      }
      if (property === "exec" || property === "dump") other.push(String(property));
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const url = new URL(`https://game-data-api.test${path}`);
  const response = await priceHandlers.list({
    request: new Request(url),
    env: { ...env, DB: recording },
    ctx: {} as ExecutionContext,
    url,
    params: { store: url.pathname.split("/")[3] },
    requestId: "test",
  });
  return { body: await response.json<BatchBody>(), batches, other };
}

interface BatchBody {
  store: string;
  region: string | null;
  items: { store: string; productId: string; prices: Record<string, unknown>[] | null; error?: string }[];
}

beforeAll(async () => {
  await migrate();
  apiKey = (await createAccount({ plan: "internal" })).key;
  await track("9100001", "us", "USD", [
    { at: now - 40 * DAY_MS, initial: 1999, final: 1999 },
    { at: now - 2 * DAY_MS, initial: 1999, final: 999 },
  ]);
  await track("9100001", "ca", "CAD", [{ at: now - 3 * DAY_MS, initial: 2599, final: 2599 }]);
  await track("9100002", "us", "USD", [{ at: now - DAY_MS, initial: 499, final: 499 }]);
  // A 500 run of 60 changes (the initial price alternates) before the 12-month window, then 900.
  const windowStart = now - WINDOWS.months12;
  const run = Array.from({ length: 60 }, (_, index) => ({
    at: windowStart - (60 - index) * DAY_MS,
    initial: index % 2 === 0 ? 1000 : 1100,
    final: 500,
  }));
  await track("9100003", "us", "USD", [...run, { at: now - 10 * DAY_MS, initial: 1000, final: 900 }]);
  await track("9100004", "us", "USD", [{ at: now - 10 * DAY_MS, initial: 1500, final: 1500 }]);
  expect(bucketOf("9100004")).not.toBe(bucketOf("9100002"));
  await check("steam", "us", bucketCheckKey(bucketOf("9100002")), { "9100002": now - HOUR_MS, "9100004": now - HOUR_MS });
  await track(
    "9100005",
    "us",
    "USD",
    Array.from({ length: 300 }, (_, index) => ({ at: now - (300 - index) * HOUR_MS, initial: 1000, final: 900 + (index % 2) * 50 })),
  );
  await track("9NBLGGH4R315", "us", "USD", [{ at: now - 10 * DAY_MS, initial: 5999, final: 2999 }], "xbox");
  await check("xbox", "us", "hot:sale:1", { "9NBLGGH4R315": now - 2 * HOUR_MS });
  await track("1207658787", "us", "USD", [{ at: now - 10 * DAY_MS, initial: 999, final: 499 }], "gog");
  await check("gog", "us", "page:p0:1", { "1207658787": now - 3 * HOUR_MS });
});

describe("batch current prices", () => {
  it("returns each id's product body in request order, with untracked and malformed ids as entries", async () => {
    const response = await get("/v1/prices/steam?ids=9100001,123,abc,9100001,%209100002%20&region=us");
    expect(response.status).toBe(200);
    const body = await response.json<BatchBody>();
    expect(body.store).toBe("steam");
    expect(body.region).toBe("us");
    expect(body.items.map((item) => [item.productId, item.error ?? "ok"])).toEqual([
      ["9100001", "ok"],
      ["123", "not_tracked"],
      ["abc", "invalid_product_id"],
      ["9100002", "ok"],
    ]);
    expect(body.items[1]).toEqual({ store: "steam", productId: "123", prices: null, error: "not_tracked" });
    for (const item of [body.items[0], body.items[3]]) {
      const single = await (await get(`/v1/prices/steam/${item.productId}?region=us`)).json();
      expect(item).toEqual(single);
    }
  });

  it("serves every region without a region filter, like the product route", async () => {
    const body = await (await get("/v1/prices/steam?ids=9100001,9100002")).json<BatchBody>();
    expect(body.region).toBeNull();
    expect(body.items[0].prices?.map((price) => price.region)).toEqual(["ca", "us"]);
    expect(body.items[0]).toEqual(await (await get("/v1/prices/steam/9100001")).json());
    expect(body.items[1]).toEqual(await (await get("/v1/prices/steam/9100002")).json());
  });

  it("bounds the 12-month low's lookback to the last 50 changes before the window", async () => {
    const body = await (await get("/v1/prices/steam?ids=9100003&region=us")).json<BatchBody>();
    const lows = body.items[0].prices?.[0].lows as { months12: { finalMinor: number; since: string; sinceExact: boolean } };
    // The 500 run started 60 changes before the window; the read sees only the last 50 of them.
    expect(lows.months12).toEqual({
      finalMinor: 500,
      since: new Date(now - WINDOWS.months12 - 50 * DAY_MS).toISOString(),
      sinceExact: false,
    });
    expect(body.items[0]).toEqual(await (await get("/v1/prices/steam/9100003?region=us")).json());
  });

  it("reads 50 ids in one D1 round trip: current rows, check rows and five history chunks", async () => {
    const ids = Array.from({ length: 50 }, (_, index) => String(9100001 + index));
    const { body, batches, other } = await handled(`/v1/prices/steam?ids=${ids.join(",")}`);
    expect(body.items).toHaveLength(50);
    expect(body.items.filter((item) => item.prices !== null).map((item) => item.productId)).toEqual([
      "9100001",
      "9100002",
      "9100003",
      "9100004",
      "9100005",
    ]);
    expect(batches.map((batch) => batch.statements)).toEqual([7]);
    expect(other).toEqual([]);
  });

  it("reads one product's history by primary-key range, not the store's", async () => {
    // 9100005 holds 300 changes; 9100002's read must not walk them.
    const { body, batches } = await handled("/v1/prices/steam?ids=9100002&region=us");
    expect(body.items[0].prices).toHaveLength(1);
    const [, , history] = batches[0].rowsRead;
    expect(history).toBeLessThan(20);
  });

  it("seeks the applicable Steam daily and heat buckets without reading the whole region", async () => {
    await Promise.all(Array.from({ length: 64 }, (_, index) => check("steam", "us", `unrelated:${index}`, {})));
    const { batches } = await handled("/v1/prices/steam?ids=9100002&region=us");
    // At most six candidate keys, with one JSON expansion and an indexed seek per key.
    expect(batches[0].rowsRead[1]).toBeLessThan(24);
  });

  it("stops serving cached amounts when the price confirmation expires", async () => {
    const boundary = now + STALE_AFTER_MS;
    await track("9100120", "us", "USD", [{ at: now, initial: 1000, final: 500 }]);
    const clock = vi.spyOn(Date, "now").mockReturnValue(boundary - 10_000);
    try {
      const path = "/v1/prices/steam/9100120?region=us";
      const first = await get(path);
      expect(first.headers.get("X-Read-Cache")).toBe("miss");
      expect(await first.json()).toMatchObject({ prices: [{ status: "priced" }] });
      clock.mockReturnValue(boundary);
      const hit = await get(path);
      expect(hit.headers.get("X-Read-Cache")).toBe("isolate");
      expect(await hit.json()).toMatchObject({ prices: [{ status: "priced" }] });
      clock.mockReturnValue(boundary + 1);
      expect(await (await get(path)).json()).toMatchObject({ prices: [{ status: "stale", price: null }] });
    } finally {
      clock.mockRestore();
    }
  });

  it("serves explicit checked times, staleness and an exact low", async () => {
    const body = (await (await get("/v1/prices/steam?ids=9100001,9100002,9100004&region=us")).json()) as BatchBody;
    const [first, second, unconfirmed] = body.items.map((item) => item.prices?.[0] as Record<string, unknown>);
    // No check row: checked by its own change two days ago, still fresh; history starts at first sight.
    expect(first).toMatchObject({
      status: "priced",
      checkedAt: new Date(now - 2 * DAY_MS).toISOString(),
      lows: { months12: { finalMinor: 999, since: new Date(now - 2 * DAY_MS).toISOString(), sinceExact: true } },
    });
    expect(second).toMatchObject({ status: "priced", checkedAt: new Date(now - HOUR_MS).toISOString() });
    // 9100004 sits in 9100002's bucket map from an older assignment: that row must not confirm it.
    expect(unconfirmed).toMatchObject({ status: "stale", price: null, checkedAt: new Date(now - 10 * DAY_MS).toISOString() });
    const alone = (await (await get("/v1/prices/steam/9100004?region=us")).json()) as { prices: Record<string, unknown>[] };
    expect(alone.prices[0]).toEqual(unconfirmed);
  });

  it("accepts HOT page confirmations on a batch store and any page row on a listing store", async () => {
    const xbox = (await (await get("/v1/prices/xbox?ids=9NBLGGH4R315&region=us")).json()) as BatchBody;
    expect(xbox.items[0].prices?.[0]).toMatchObject({ status: "priced", checkedAt: new Date(now - 2 * HOUR_MS).toISOString() });
    const gog = (await (await get("/v1/prices/gog?ids=1207658787&region=us")).json()) as BatchBody;
    expect(gog.items[0].prices?.[0]).toMatchObject({ status: "priced", checkedAt: new Date(now - 3 * HOUR_MS).toISOString() });
  });

  it("merges repeated ids parameters in request order", async () => {
    const body = (await (await get("/v1/prices/steam?ids=9100002&ids=9100001,9100002&region=us")).json()) as BatchBody;
    expect(body.items.map((item) => item.productId)).toEqual(["9100002", "9100001"]);
  });

  it("enforces the id limit after dropping duplicates", async () => {
    const ids = Array.from({ length: BATCH_IDS_MAX }, (_, index) => String(9200001 + index));
    const full = await get(`/v1/prices/steam?ids=${[...ids, ...ids].join(",")}&region=us`);
    expect(full.status).toBe(200);
    expect((await full.json<BatchBody>()).items).toHaveLength(BATCH_IDS_MAX);
    const over = await get(`/v1/prices/steam?ids=${[...ids, "9300001"].join(",")}&region=us`);
    expect(over.status).toBe(400);
    expect((await over.json<{ error: { code: string } }>()).error.code).toBe("too_many_ids");
  });

  it("rejects an empty id list, a bad region and listing parameters", async () => {
    const code = async (path: string) => {
      const response = await get(path);
      return [response.status, (await response.json<{ error: { code: string } }>()).error.code];
    };
    expect(await code("/v1/prices/steam?ids=")).toEqual([400, "ids_required"]);
    expect(await code("/v1/prices/steam?ids=,,")).toEqual([400, "ids_required"]);
    expect(await code("/v1/prices/steam?ids=620&region=zz")).toEqual([400, "invalid_region"]);
    expect(await code("/v1/prices/steam?ids=620&region=us&limit=5")).toEqual([400, "invalid_query"]);
    expect(await code("/v1/prices/steam?ids=620&after=1")).toEqual([400, "invalid_query"]);
    expect(await code("/v1/prices/nostore?ids=620")).toEqual([404, "unknown_store"]);
  });
});
