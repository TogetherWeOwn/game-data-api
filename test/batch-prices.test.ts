import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { call, createAccount, migrate } from "./helpers";
import { bucketCheckKey, bucketOf, DAY_MS, HOUR_MS, STALE_AFTER_MS } from "../src/prices/engine";
import { WINDOWS } from "../src/prices/lows";
import { BATCH_IDS_MAX, priceHandlers } from "../src/prices/read";
import { applyOffers, recordFailure } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import { gogAdapter } from "../src/stores/gog/adapter";

let apiKey = "";
const get = (path: string) => call(path, { key: apiKey });
const now = Date.now();

interface Change {
  at: number;
  initial: number;
  final: number;
}

async function track(
  productId: string,
  region: string,
  currency: string,
  changes: Change[],
  store = "steam",
) {
  const statements = changes.map((change) =>
    env.DB.prepare(
      `INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
         final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
       VALUES (?9, ?1, ?2, ?3, 'priced', ?4, ?5, ?6, ?7, ?8, 'store_api', 'direct', 1, 'test')`,
    ).bind(
      productId,
      region,
      change.at,
      currency,
      change.initial,
      change.final,
      Math.round(100 - (change.final * 100) / change.initial),
      `${change.initial}:${change.final}`,
      store,
    ),
  );
  const last = changes[changes.length - 1];
  const low = changes.reduce(
    (min, change) => (change.final < min.final ? change : min),
    changes[0],
  );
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

async function check(
  store: string,
  region: string,
  checkKey: string,
  confirmed: Record<string, number>,
) {
  await env.DB.prepare(
    `INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, confirmed, confirmed_count,
       previous_success_at, source_read_at)
     VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, 0, ?4)`,
  )
    .bind(store, region, checkKey, now, JSON.stringify(confirmed), Object.keys(confirmed).length)
    .run();
}

async function handled<Body = BatchBody>(path: string, beforeBatch?: () => Promise<unknown>) {
  const batches: { statements: number; rowsRead: number[] }[] = [];
  const other: string[] = [];
  const recording = new Proxy(env.DB, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          await beforeBatch?.();
          const results = await target.batch(statements);
          batches.push({
            statements: statements.length,
            rowsRead: results.map((result) => result.meta.rows_read),
          });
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
  return { body: await response.json<Body>(), batches, other };
}

interface BatchBody {
  store: string;
  region: string | null;
  items: {
    store: string;
    productId: string;
    prices: Record<string, unknown>[] | null;
    error?: string;
  }[];
}

interface ListingBody {
  next: string | null;
  items: ({ productId: string } & Record<string, unknown>)[];
}

function expectSameProductPrice(
  item: BatchBody["items"][number],
  single: BatchBody["items"][number],
) {
  expect(single).toEqual({
    ...item,
    prices:
      item.prices?.map((price) => ({ ...price, checked_ago_seconds: expect.any(Number) })) ?? null,
  });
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
  const windowStart = now - WINDOWS.months12;
  const run = Array.from({ length: 60 }, (_, index) => ({
    at: windowStart - (60 - index) * DAY_MS,
    initial: index % 2 === 0 ? 1000 : 1100,
    final: 500,
  }));
  await track("9100003", "us", "USD", [
    ...run,
    { at: now - 10 * DAY_MS, initial: 1000, final: 900 },
  ]);
  await track("9100004", "us", "USD", [{ at: now - 10 * DAY_MS, initial: 1500, final: 1500 }]);
  expect(bucketOf("9100004")).not.toBe(bucketOf("9100002"));
  await check("steam", "us", bucketCheckKey(bucketOf("9100002")), {
    "9100002": now - HOUR_MS,
    "9100004": now - HOUR_MS,
  });
  await track(
    "9100005",
    "us",
    "USD",
    Array.from({ length: 300 }, (_, index) => ({
      at: now - (300 - index) * HOUR_MS,
      initial: 1000,
      final: 900 + (index % 2) * 50,
    })),
  );
  await track(
    "9NBLGGH4R315",
    "us",
    "USD",
    [{ at: now - 10 * DAY_MS, initial: 5999, final: 2999 }],
    "xbox",
  );
  await check("xbox", "us", "hot:sale:1", { "9NBLGGH4R315": now - 2 * HOUR_MS });
  await track(
    "1207658787",
    "us",
    "USD",
    [{ at: now - 10 * DAY_MS, initial: 999, final: 499 }],
    "gog",
  );
  await check("gog", "us", "page:p0:1", { "1207658787": now - 3 * HOUR_MS });
});

describe("batch current prices", () => {
  it("returns each id's product body in request order, with untracked and malformed ids as entries", async () => {
    const response = await get(
      "/v1/prices/steam?ids=9100001,123,abc,9100001,%209100002%20&region=us",
    );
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
    expect(body.items[1]).toEqual({
      store: "steam",
      productId: "123",
      prices: null,
      error: "not_tracked",
    });
    for (const item of [body.items[0], body.items[3]]) {
      const single = await (
        await get(`/v1/prices/steam/${item.productId}?region=us`)
      ).json<BatchBody["items"][number]>();
      expectSameProductPrice(item, single);
    }
  });

  it("serves every region without a region filter, like the product route", async () => {
    const body = await (await get("/v1/prices/steam?ids=9100001,9100002")).json<BatchBody>();
    expect(body.region).toBeNull();
    expect(body.items[0].prices?.map((price) => price.region)).toEqual(["ca", "us"]);
    for (const item of body.items) {
      expectSameProductPrice(
        item,
        await (await get(`/v1/prices/steam/${item.productId}`)).json<BatchBody["items"][number]>(),
      );
    }
  });

  it("bounds the 12-month low's lookback to the last 50 changes before the window", async () => {
    const body = await (await get("/v1/prices/steam?ids=9100003&region=us")).json<BatchBody>();
    const lows = body.items[0].prices?.[0].lows as {
      months12: { finalMinor: number; since: string; sinceExact: boolean };
    };
    expect(lows.months12).toEqual({
      finalMinor: 500,
      since: new Date(now - WINDOWS.months12 - 50 * DAY_MS).toISOString(),
      sinceExact: false,
    });
    expectSameProductPrice(
      body.items[0],
      await (await get("/v1/prices/steam/9100003?region=us")).json<BatchBody["items"][number]>(),
    );
  });

  it.each([2050, 2051])("only reports complete rolling lows at %i history rows", async (count) => {
    const id = String(9100999 + count);
    await track(id, "us", "USD", [
      { at: now - 2051, initial: 1000, final: 900 },
      count === 2050
        ? { at: now - 2, initial: 1000, final: 500 }
        : { at: now - 1, initial: 1000, final: 100 },
    ]);
    await env.DB.prepare(
      `WITH RECURSIVE seq(i) AS (VALUES(2) UNION ALL SELECT i+1 FROM seq WHERE i<?3)
       INSERT INTO game_price_snapshot
         (store, product_id, region, observed_at, status, currency, initial_minor, final_minor,
          discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
       SELECT 'steam', ?1, 'us', ?2 - 2052 + i, 'priced', 'USD', 1000,
         CASE WHEN i = 2050 THEN 500 ELSE 900 END, CASE WHEN i = 2050 THEN 50 ELSE 10 END,
         'cap', 'store_api', 'direct', 1, 'cap'
       FROM seq`,
    )
      .bind(id, now, count - 1)
      .run();
    const body = await (await get(`/v1/prices/steam?ids=${id}&region=us`)).json<BatchBody>();
    const low = { finalMinor: 500, since: new Date(now - 2).toISOString(), sinceExact: true };
    const latest = { finalMinor: 100, since: new Date(now - 1).toISOString(), sinceExact: true };
    expect(body.items[0].prices?.[0].lows).toMatchObject(
      count === 2050
        ? { allTime: low, months12: low, months3: low }
        : { allTime: latest, months12: null, months3: null },
    );
  });

  it("reads 50 ids in one D1 round trip: current rows, check rows and five history chunks", async () => {
    const ids = Array.from({ length: 50 }, (_, index) => String(9100001 + index));
    const { body, batches, other } = await handled(`/v1/prices/steam?ids=${ids.join(",")}`);
    expect(body.items).toHaveLength(50);
    expect(body.items.filter((item) => item.prices !== null).map((item) => item.productId)).toEqual(
      ["9100001", "9100002", "9100003", "9100004", "9100005"],
    );
    expect(batches.map((batch) => batch.statements)).toEqual([7]);
    expect(other).toEqual([]);
  });

  it("reads one product's history by primary-key range, not the store's", async () => {
    const { body, batches } = await handled("/v1/prices/steam?ids=9100002&region=us");
    expect(body.items[0].prices).toHaveLength(1);
    const [, , history] = batches[0].rowsRead;
    expect(history).toBeLessThan(20);
  });

  it("seeks the applicable Steam daily and heat buckets without reading the whole region", async () => {
    await Promise.all(
      Array.from({ length: 64 }, (_, index) => check("steam", "us", `unrelated:${index}`, {})),
    );
    const { batches } = await handled("/v1/prices/steam?ids=9100002&region=us");
    expect(batches[0].rowsRead[1]).toBeLessThan(24);
  });

  it("hides cached HOT prices after 72 hours and restores them on the next successful check", async () => {
    const productId = "9100120";
    const checkKey = bucketCheckKey(bucketOf(productId));
    const boundary = now + STALE_AFTER_MS;
    const apply = (fetchedAt: number) =>
      applyOffers(env, steamAdapter, {
        region: "us",
        checkKey,
        fetchedAt,
        bodyHash: productId,
        rawResponses: [],
        unconfirmedIds: [],
        offers: [
          {
            productId,
            status: "priced",
            currency: "USD",
            initialMinor: 1000,
            finalMinor: 500,
            discountPercent: 50,
          },
        ],
      });
    expect((await apply(now)).changes).toBe(1);
    const clock = vi.spyOn(Date, "now").mockReturnValue(boundary - 10_000);
    try {
      const paths = [
        `/v1/prices/steam/${productId}?region=us`,
        `/v1/prices/steam?ids=${productId}&region=us`,
        "/v1/prices/steam?region=us&after=9100119&limit=1",
      ];
      const readPrices = async (cache: string) =>
        Promise.all(
          paths.map(async (path) => {
            const response = await get(path);
            expect(response.headers.get("X-Read-Cache")).toBe(cache);
            type Price = { status: string; storeUrl?: string; provenance?: { storeUrl: string } };
            const body = await response.json<{
              prices?: Price[];
              items?: (Price & { prices?: Price[] })[];
            }>();
            const row = body.prices?.[0] ?? body.items?.[0].prices?.[0] ?? body.items?.[0];
            if (row === undefined) throw new Error(`Missing price from ${path}`);
            return { ...row, storeUrl: row.storeUrl ?? row.provenance?.storeUrl };
          }),
        );
      const fetched_at = new Date(now).toISOString();
      const storeUrl = steamAdapter.productUrl(productId, "us");
      for (const price of await readPrices("miss")) {
        expect(price).toMatchObject({
          status: "priced",
          fetched_at,
          checked_ago_seconds: 259_190,
          storeUrl,
        });
      }
      clock.mockReturnValue(boundary);
      for (const price of await readPrices("isolate")) expect(price.status).toBe("priced");
      clock.mockReturnValue(boundary + 1);
      await recordFailure(
        env,
        "steam",
        "us",
        checkKey,
        { storeCalls: 1, rejected: 0 },
        "upstream blocked",
        boundary + 1,
      );
      for (const price of await readPrices("miss")) {
        expect(price).toMatchObject({
          status: "stale",
          price: null,
          fetched_at,
          checked_ago_seconds: 259_200,
          storeUrl,
        });
      }
      const history = await get(`/v1/prices/steam/${productId}/history?region=us`);
      expect(await history.json()).toMatchObject({
        changes: [{ status: "priced", fetched_at, checked_ago_seconds: 259_200 }],
      });

      const recoveredAt = boundary + 2;
      clock.mockReturnValue(recoveredAt);
      expect((await apply(recoveredAt)).changes).toBe(0);
      for (const price of await readPrices("miss")) {
        expect(price).toMatchObject({
          status: "priced",
          price: { finalMinor: 500 },
          fetched_at,
          checkedAt: new Date(recoveredAt).toISOString(),
          checked_ago_seconds: 0,
          storeUrl,
        });
      }
    } finally {
      clock.mockRestore();
    }
  });

  it("serves explicit checked times, staleness and an exact low", async () => {
    const body = (await (
      await get("/v1/prices/steam?ids=9100001,9100002,9100004&region=us")
    ).json()) as BatchBody;
    const [first, second, unconfirmed] = body.items.map(
      (item) => item.prices?.[0] as Record<string, unknown>,
    );
    expect(first).toMatchObject({
      status: "priced",
      checkedAt: new Date(now - 2 * DAY_MS).toISOString(),
      lows: {
        months12: {
          finalMinor: 999,
          since: new Date(now - 2 * DAY_MS).toISOString(),
          sinceExact: true,
        },
      },
    });
    expect(second).toMatchObject({
      status: "priced",
      checkedAt: new Date(now - HOUR_MS).toISOString(),
    });
    expect(unconfirmed).toMatchObject({
      status: "stale",
      price: null,
      checkedAt: new Date(now - 10 * DAY_MS).toISOString(),
    });
    const alone = (await (await get("/v1/prices/steam/9100004?region=us")).json()) as {
      prices: Record<string, unknown>[];
    };
    expect(alone.prices[0]).toEqual({ ...unconfirmed, checked_ago_seconds: expect.any(Number) });
    const listing = await (
      await get("/v1/prices/steam?region=us&after=9100001&limit=3")
    ).json<{ items: Record<string, unknown>[] }>();
    expect(listing.items.find((item) => item.productId === "9100004")).toMatchObject({
      status: "stale",
      price: null,
      fetched_at: new Date(now - 10 * DAY_MS).toISOString(),
    });
  });

  it("accepts HOT page confirmations on a batch store and any page row on a listing store", async () => {
    const xbox = (await (
      await get("/v1/prices/xbox?ids=9NBLGGH4R315&region=us")
    ).json()) as BatchBody;
    expect(xbox.items[0].prices?.[0]).toMatchObject({
      status: "priced",
      checkedAt: new Date(now - 2 * HOUR_MS).toISOString(),
    });
    const gog = (await (await get("/v1/prices/gog?ids=1207658787&region=us")).json()) as BatchBody;
    expect(gog.items[0].prices?.[0]).toMatchObject({
      status: "priced",
      checkedAt: new Date(now - 3 * HOUR_MS).toISOString(),
    });
  });

  describe("listing confirmation visibility", () => {
    const older = now - 70 * HOUR_MS;
    const expired = now - 74 * HOUR_MS;
    const newer = now - HOUR_MS;
    const prices = { "7700001": older, "7700002": older, "7700003": expired, "7700004": older };

    beforeAll(async () => {
      for (const id of Object.keys(prices)) {
        await track(
          id,
          "gb",
          "GBP",
          [{ at: now - 80 * HOUR_MS, initial: 4000, final: 4000 }],
          "gog",
        );
      }
      await env.DB.prepare(
        "UPDATE price_current SET api_sellable = 0 WHERE store = 'gog' AND product_id = '7700004'",
      ).run();
      await check("gog", "gb", "page:public", prices);
      await check("gog", "gb", "page:private", {
        "7700001": newer,
        "7700003": newer,
        "7700004": newer,
      });
      await check("gog", "gb", "page:affiliate", { "7700002": newer });
      await env.DB.prepare(`UPDATE price_check SET api_sellable = (check_key != 'page:private'),
        source_route = CASE WHEN check_key = 'page:affiliate' THEN 'affiliate_feed' ELSE 'store_api' END
        WHERE store = 'gog' AND region = 'gb'`).run();
    });

    it.each([
      ["public price with a private check", "7700001", older],
      ["public price with an affiliate check", "7700002", older],
      ["expired public price with a private check", "7700003", expired],
      ["unsellable price with a private check", "7700004", newer],
    ] as const)("matches product freshness for a %s", async (_, id, expected) => {
      for (const plan of ["business", "internal"]) {
        const key = plan === "internal" ? apiKey : (await createAccount({ plan })).key;
        const product = await (
          await call(`/v1/prices/gog/${id}?region=gb`, { key })
        ).json<{ prices: { checkedAt: string; status: string }[] }>();
        const listing = await (await call("/v1/prices/gog?region=gb", { key })).json<ListingBody>();
        const { checkedAt, status } = product.prices[0];
        expect(checkedAt).toBe(new Date(expected).toISOString());
        expect(listing.items.find((item) => item.productId === id)).toMatchObject({
          checkedAt,
          status,
        });
      }
    });
  });

  it("keeps the newest applicable confirmation and paginates stale listing prices", async () => {
    const [fresh, expired, missing] = ["1207658790", "1207658791", "1207658792"];
    const changedAt = now - 80 * HOUR_MS;
    const newest = now - HOUR_MS;
    const expiredAt = now - STALE_AFTER_MS - 1;
    for (const id of [fresh, expired, missing]) {
      await track(id, "us", "USD", [{ at: changedAt, initial: 999, final: 499 }], "gog");
    }
    await check("gog", "us", "page:older", { [fresh]: now - 2 * HOUR_MS, [expired]: expiredAt });
    await check("gog", "us", "hot:detail", { [fresh]: newest });
    await check("gog", "de", "page:other-region", { [expired]: now, [missing]: now });
    await env.DB.prepare(`INSERT INTO price_check (store, region, check_key, checked_at, last_success_at,
        confirmed, previous_success_at, source_read_at)
      VALUES ('gog', 'us', 'page:partial', ?1, ?1, ?2, 0, ?1)`)
      .bind(
        now,
        `{"${fresh}":${newest}.0,"${expired}":${now},"${expired}":"${now}","${missing}":true}`,
      )
      .run();

    const start = "/v1/prices/gog?region=us&limit=2&after=";
    const page = await (await get(`${start}1207658789`)).json<ListingBody>();
    expect(page.next).toBe(expired);
    expect(page.items).toMatchObject([
      {
        productId: fresh,
        status: "priced",
        price: { finalMinor: 499 },
        checkedAt: new Date(newest).toISOString(),
      },
      {
        productId: expired,
        status: "stale",
        price: null,
        checkedAt: new Date(expiredAt).toISOString(),
      },
    ]);
    const tail = await (await get(`${start}${page.next}`)).json<ListingBody>();
    expect(tail).toMatchObject({
      next: null,
      items: [
        {
          productId: missing,
          status: "stale",
          price: null,
          checkedAt: new Date(changedAt).toISOString(),
        },
      ],
    });
    expect(await (await get(`${start}${missing}`)).json()).toMatchObject({ next: null, items: [] });
  });

  it("reads a listing price and its confirmation together when a refresh commits after page selection", async () => {
    const productId = "1207658788";
    const refreshedAt = now - HOUR_MS;
    const apply = (fetchedAt: number, finalMinor: number) =>
      applyOffers(env, gogAdapter, {
        region: "us",
        checkKey: "page:interleaving",
        fetchedAt,
        bodyHash: productId,
        rawResponses: [],
        unconfirmedIds: [],
        offers: [
          {
            productId,
            status: "priced",
            currency: "USD",
            initialMinor: 1000,
            finalMinor,
            discountPercent: (1000 - finalMinor) / 10,
          },
        ],
      });
    await apply(now - 2 * HOUR_MS, 600);
    const { body, batches } = await handled<ListingBody>(
      "/v1/prices/gog?region=us&after=1207658787&limit=1",
      () => apply(refreshedAt, 500),
    );
    expect(batches.map(({ statements }) => statements)).toEqual([2]);
    expect(body).toMatchObject({
      next: productId,
      items: [
        {
          productId,
          price: { finalMinor: 500 },
          fetched_at: new Date(refreshedAt).toISOString(),
          checkedAt: new Date(refreshedAt).toISOString(),
        },
      ],
    });
  });

  it("matches long listing IDs containing quotes and Unicode at the page limit", async () => {
    const first = `édition.🎮.O'Brian\"${"a".repeat(180)}0000`;
    const last = first.slice(0, -4) + "0999";
    const checkedAt = now - HOUR_MS;
    await env.DB.prepare(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<999)
      INSERT INTO price_current
        (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
         state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at)
      SELECT 'gamesporium', ?1 || printf('%04d', i), 'de', 'priced', 'EUR', 1000, 500, 50,
        'fixture', ?2, 'store_api', 'direct', 1, 'fixture', ?2 FROM n`)
      .bind(first.slice(0, -4), now - 80 * HOUR_MS)
      .run();
    await check("gamesporium", "de", "page:long-ids", { [first]: checkedAt, [last]: checkedAt });

    const { body } = await handled<ListingBody>("/v1/prices/gamesporium?region=de&limit=1000");
    expect(body.items).toHaveLength(1000);
    expect(body.next).toBe(last);
    for (const [id, item] of [
      [first, body.items[0]],
      [last, body.items.at(-1)],
    ]) {
      expect(item).toMatchObject({
        productId: id,
        status: "priced",
        checkedAt: new Date(checkedAt).toISOString(),
      });
    }
  });

  it("confirms a full page of spread-out IDs through the grouped fallback", async () => {
    let seed = 12345;
    const ids = new Set<string>();
    while (ids.size < 1000) {
      let id = "";
      for (let i = 0; i < 12; i++) {
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        id += "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"[(seed >>> 16) % 36];
      }
      ids.add(id);
    }
    const sorted = [...ids].sort();
    const checkedAt = now - HOUR_MS;
    await env.DB.prepare(`INSERT INTO price_current
        (store, product_id, region, status, currency, initial_minor, final_minor, discount_percent,
         state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at)
      SELECT 'zapagames', value, 'us', 'priced', 'USD', 1000, 500, 50,
        'fixture', ?2, 'store_api', 'direct', 1, 'fixture', ?2 FROM json_each(?1)`)
      .bind(JSON.stringify(sorted), now - 80 * HOUR_MS)
      .run();
    await check(
      "zapagames",
      "us",
      "page:spread-ids",
      Object.fromEntries(sorted.map((id) => [id, checkedAt])),
    );

    const { body, batches } = await handled<ListingBody>(
      "/v1/prices/zapagames?region=us&limit=1000",
    );
    expect(batches[0].rowsRead[1]).toBe(1);
    expect(body.items.map((item) => item.productId)).toEqual(sorted);
    expect(
      body.items.every(
        (item) => item.status === "priced" && item.checkedAt === new Date(checkedAt).toISOString(),
      ),
    ).toBe(true);
  });

  it("merges repeated ids parameters in request order", async () => {
    const body = (await (
      await get("/v1/prices/steam?ids=9100002&ids=9100001,9100002&region=us")
    ).json()) as BatchBody;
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
    expect(await code("/v1/prices/steam?ids=620&region=us&limit=5")).toEqual([
      400,
      "invalid_query",
    ]);
    expect(await code("/v1/prices/steam?ids=620&after=1")).toEqual([400, "invalid_query"]);
    expect(await code("/v1/prices/nostore?ids=620")).toEqual([404, "unknown_store"]);
  });
});
