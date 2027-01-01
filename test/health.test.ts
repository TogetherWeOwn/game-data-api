import { applyD1Migrations, createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { version } from "../package.json";
import worker from "../src/index";
import { ADAPTERS, DAY_MS, HOUR_MS, utcDay } from "../src/prices/engine";
import { refreshListingEntry } from "../src/prices/listing";
import {
  cachedPriceHealth,
  priceHealth,
  PRICE_HEALTH_TTL_MS,
  regionsWithoutFreshPrices,
  snapshotPriceFreshness,
} from "../src/prices/overview";
import { readCurrentPrices } from "../src/prices/read";
import { addRefreshDay, applyOffers } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import { operatorStoreStatus } from "../src/prices/store-status";
import { discoverAdapter } from "../src/stores/discover/adapter";
import { discoverListingEntry, discoverProductEntry } from "../src/stores/discover/plan";

const healthUrl = "https://game-data-api.test/v1/health";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

describe("GET /v1/health", () => {
  it("reports the version and commit after reading the migrated database", async () => {
    const response = await exports.default.fetch(healthUrl);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const { prices, ...rest } = (await response.json()) as { prices: Record<string, unknown> };
    expect(prices.gog).toEqual({
      route: "store_api",
      fetch_step: "direct",
      state: "ok",
      last_checked_at: null,
      last_success_at: null,
      price_freshness: "pending",
      canary: {
        status: "pending",
        last_run_at: null,
        last_pass_at: null,
        streak_started_at: null,
        streak_runs: 0,
        gate_opened_at: null,
        cadence_hours: 1,
        observed_sale_window: null,
        operator_sale_window: null,
        sale_window: null,
      },
    });
    expect(rest).toEqual({
      version,
      commit: "local",
      d1Reachable: true,
      battlenetIngestEnabled: false,
      ingestStores: [],
      catalog: {
        steam: { status: "pending", last_completed_at: null, mapped_count: null },
        gog: { status: "pending", last_completed_at: null, mapped_count: null },
        igdb: { status: "disabled: no credentials" },
      },
      igdbDump: { status: "disabled: no credentials" },
      subscriptions: {
        "game-pass": { status: "pending", last_verified: null },
        "ea-play": { status: "pending", last_verified: null },
        "ubisoft-plus": { status: "pending", last_verified: null },
        "ps-plus": { status: "pending", last_verified: null },
        "apple-arcade": { status: "pending", last_verified: null },
      },
      billing: { mode: "test", deploy: "local", webhook: "unverified" },
    });
  });

  it("reports per-store price freshness, canary gate and back-off without prices or failure text", async () => {
    const t = Date.UTC(2026, 11, 3, 6);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO price_check (store, region, check_key, checked_at, last_success_at) VALUES ('steam', 'us', 'bucket:1', ?1, ?1), ('steam', 'gb', 'bucket:1', ?2, ?3)",
      ).bind(t, t + 60_000, t - 60_000),
      env.DB.prepare(
        "INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, last_failure, runs, passes, enabled_at) VALUES ('steam', NULL, ?1, ?2, 'secret detail', 6, 5, ?2)",
      ).bind(t, t - 6 * 3_600_000),
      env.DB.prepare(
        "INSERT INTO store_health (store, state, consecutive_blocks, blocked_until, updated_at) VALUES ('steam', 'blocked', 1, ?1, ?2)",
      ).bind(Date.now() + 900_000, t),
    ]);
    try {
      const body = { prices: await priceHealth(env, t + 60_000) };
      expect(body.prices.steam).toEqual({
        route: "store_api",
        fetch_step: "direct",
        state: "blocked",
        blocked_until: expect.any(String),
        last_checked_at: new Date(t + 60_000).toISOString(),
        last_success_at: new Date(t).toISOString(),
        price_freshness: "warming",
        canary: {
          status: "failing",
          last_run_at: new Date(t).toISOString(),
          last_pass_at: new Date(t - 6 * 3_600_000).toISOString(),
          streak_started_at: null,
          streak_runs: 0,
          gate_opened_at: new Date(t - 6 * 3_600_000).toISOString(),
          cadence_hours: 6,
          observed_sale_window: null,
          operator_sale_window: null,
          sale_window: {
            source: "steamworks_calendar",
            starts_at: "2026-12-17T18:00:00.000Z",
            ends_at: "2027-01-04T18:00:00.000Z",
            during_hours: 1,
            after_hours: 6,
          },
        },
      });
      expect(JSON.stringify(body)).not.toContain("secret detail");
    } finally {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM price_check WHERE store = 'steam'"),
        env.DB.prepare("DELETE FROM store_canary WHERE store = 'steam'"),
        env.DB.prepare("DELETE FROM store_health WHERE store = 'steam'"),
      ]);
    }
  });

  it("reports Steam's sale cadence and returns to six hours at the end of the sale", async () => {
    const opens = Date.parse("2026-12-17T18:00:00Z");
    const closes = Date.parse("2027-01-04T18:00:00Z");
    await env.DB.prepare(
      "INSERT INTO store_canary (store, last_run_at, last_pass_at, streak_started_at, enabled_at) VALUES ('steam', ?1, ?1, ?1, ?1), ('gog', ?1, ?1, ?1, ?1)",
    )
      .bind(opens - 6 * HOUR_MS)
      .run();
    try {
      const before = await priceHealth(env, opens - 1);
      expect(before.steam.canary).toMatchObject({
        cadence_hours: 6,
        sale_window: {
          starts_at: "2026-12-17T18:00:00.000Z",
          ends_at: "2027-01-04T18:00:00.000Z",
          during_hours: 1,
          after_hours: 6,
        },
      });
      const during = await priceHealth(env, opens);
      expect(during.steam.canary?.cadence_hours).toBe(1);
      expect(during.gog.canary).toMatchObject({ cadence_hours: 6, sale_window: null });
      expect((await priceHealth(env, closes)).steam.canary).toMatchObject({
        cadence_hours: 6,
        sale_window: { starts_at: "2027-03-18T17:00:00.000Z" },
      });
    } finally {
      await env.DB.prepare("DELETE FROM store_canary WHERE store IN ('steam', 'gog')").run();
    }
  });

  it("uses a 24-hour price window, including unchanged prices and excluding empty or unpriced refreshes", async () => {
    const now = Date.UTC(2026, 11, 4, 12);
    await env.DB.prepare(
      "INSERT INTO store_canary (store, last_run_at, last_pass_at, enabled_at) VALUES ('steam', ?1, ?1, ?2)",
    )
      .bind(now - HOUR_MS, now - 2 * DAY_MS)
      .run();
    const offer = {
      productId: "620",
      status: "priced",
      currency: "USD",
      initialMinor: 999,
      finalMinor: 999,
      discountPercent: 0,
    } as const;
    const observe = (fetchedAt: number, offers = [offer], checkKey = "bucket:1") =>
      applyOffers(env, steamAdapter, {
        region: "us",
        checkKey,
        offers,
        unconfirmedIds: [],
        rawResponses: [],
        bodyHash: "same-body",
        fetchedAt,
      });
    await observe(now - DAY_MS);
    await observe(now - HOUR_MS, [], "bucket:2");
    const expired = await priceHealth(env, now);
    expect(expired.steam).toMatchObject({
      price_freshness: "stale",
      last_success_at: new Date(now - HOUR_MS).toISOString(),
    });
    const unchanged = await observe(now - HOUR_MS);
    expect(unchanged.changes).toBe(0);
    await snapshotPriceFreshness(env, now);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM price_check WHERE store = 'steam'"),
      env.DB.prepare("DELETE FROM store_canary WHERE store = 'steam'"),
    ]);
    const lastSuccess = new Date(now - HOUR_MS).toISOString();
    expect((await cachedPriceHealth(env, now)).steam).toMatchObject({
      price_freshness: "fresh",
      last_success_at: lastSuccess,
    });
    expect((await cachedPriceHealth(env, now + 2 * HOUR_MS)).steam).toMatchObject({
      price_freshness: "unknown",
      last_success_at: lastSuccess,
    });
  });

  it("counts a signal listing's confirmed prices and expires them at the 24-hour boundary", async () => {
    const now = Date.UTC(2026, 11, 5, 12);
    const checkedAt = now - HOUR_MS;
    const detailAt = now - 2 * DAY_MS;
    const offer = {
      productId: "mad-metal",
      status: "priced",
      currency: "EUR",
      initialMinor: 999,
      finalMinor: 999,
      discountPercent: 0,
    } as const;
    const check = (fetchedAt: number, confirmedIds: string[]) =>
      applyOffers(env, discoverAdapter, {
        region: "de",
        checkKey: "discover:de:page:0",
        fetchedAt,
        confirmedIds,
        offers: [],
        unconfirmedIds: [],
        rawResponses: [],
        bodyHash: "listing",
      });
    const store = async (at: number) =>
      (await operatorStoreStatus(env, at)).stores.find((row) => row.store === "discover");
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO store_canary (store, last_run_at, last_pass_at, enabled_at) VALUES ('discover', ?1, ?1, ?1)",
      ).bind(detailAt),
      env.DB.prepare(`INSERT INTO listing_signal (store, region, product_id, signal_key, signal_since, read_at)
                      VALUES ('discover', 'de', ?1, 'signal', ?2, ?2)`).bind(
        offer.productId,
        detailAt,
      ),
    ]);
    try {
      await applyOffers(env, discoverAdapter, {
        region: "de",
        checkKey: "discover:de:product:mad-metal",
        recordCheck: false,
        fetchedAt: detailAt,
        offers: [offer],
        unconfirmedIds: [],
        rawResponses: [],
        bodyHash: "detail",
      });
      const signal = env.DB.prepare(`UPDATE listing_signal SET signal_since = ?1, read_at = ?2
        WHERE store = 'discover' AND region = 'de' AND product_id = ?3`);
      await signal.bind(checkedAt, checkedAt - 1, offer.productId).run();
      expect(await regionsWithoutFreshPrices(env.DB, "discover", ["de"], now)).toEqual(["de"]);
      expect(await store(now)).toMatchObject({ price_freshness: "stale" });
      await signal.bind(checkedAt, checkedAt, offer.productId).run();
      expect(await regionsWithoutFreshPrices(env.DB, "discover", ["de"], now)).toEqual([]);
      expect(await store(now)).toMatchObject({ price_freshness: "fresh" });
      await signal.bind(detailAt, detailAt, offer.productId).run();
      await check(checkedAt - 1, []);
      expect(await store(now)).toMatchObject({ price_freshness: "stale" });

      await check(checkedAt, [offer.productId]);
      const prices = await readCurrentPrices(
        env,
        discoverAdapter,
        [offer.productId],
        ["de"],
        now,
        "withhold",
        undefined,
        false,
      );
      expect(prices.get(offer.productId)?.[0]).toMatchObject({
        status: "priced",
        checkedAt: new Date(checkedAt).toISOString(),
      });
      expect(await store(checkedAt + DAY_MS - 1)).toMatchObject({ price_freshness: "fresh" });
      await snapshotPriceFreshness(env, checkedAt + DAY_MS - 1);
      expect((await cachedPriceHealth(env, checkedAt + DAY_MS - 1)).discover.price_freshness).toBe(
        "fresh",
      );
      expect(await store(checkedAt + DAY_MS)).toMatchObject({ price_freshness: "stale" });
      await snapshotPriceFreshness(env, checkedAt + DAY_MS);
      expect(
        (await cachedPriceHealth(env, checkedAt + DAY_MS - 1 + PRICE_HEALTH_TTL_MS)).discover
          .price_freshness,
      ).toBe("stale");

      await env.DB.prepare("UPDATE listing_signal SET read_at = ?1 WHERE store = 'discover'")
        .bind(checkedAt + DAY_MS)
        .run();
      expect(await store(checkedAt + DAY_MS)).toMatchObject({ price_freshness: "fresh" });
      await env.DB.prepare("DELETE FROM price_check WHERE store = 'discover'").run();
      expect(await store(checkedAt + DAY_MS)).toMatchObject({ price_freshness: "fresh" });
    } finally {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM price_check WHERE store = 'discover'"),
        env.DB.prepare("DELETE FROM price_current WHERE store = 'discover'"),
        env.DB.prepare("DELETE FROM game_price_snapshot WHERE store = 'discover'"),
        env.DB.prepare("DELETE FROM listing_signal WHERE store = 'discover'"),
        env.DB.prepare("DELETE FROM store_canary WHERE store = 'discover'"),
      ]);
      await env.DATA.delete("store-health/price-freshness-v2.json");
    }
  });

  it("stops counting Discover's stored listing confirmation after a detail 404", async () => {
    const startedAt = Date.UTC(2026, 11, 5, 12);
    const detailAt = startedAt + 1;
    const confirmedAt = startedAt + HOUR_MS;
    const missingAt = confirmedAt + HOUR_MS;
    const region = discoverAdapter.regions[0];
    const productId = "synthetic-game";
    const productUuid = "00000000-0000-4000-8000-000000000001";
    const pricing = { currency: "EUR", price: 999, finalPrice: 999 };
    const listing = {
      kind: "price.listing",
      store: discoverAdapter.store,
      region: region.code,
      entry: discoverListingEntry(region),
      sweep: "full",
      first: true,
    } as const;
    const detail = {
      kind: "price.detail",
      store: discoverAdapter.store,
      region: region.code,
      entry: discoverProductEntry(region, productId, productUuid),
    } as const;
    const listingBody = {
      content: [{ alias: productId, name: "Synthetic Game", productId: productUuid, pricing }],
      totalElements: 1,
    };
    const detailBody = {
      sellableProductDetail: {
        productId: productUuid,
        skus: [{ availableCountries: ["DE"], pricing }],
      },
    };
    const queue = { send: async () => {}, sendBatch: async () => {} } as unknown as Queue;
    const runtime = {
      ...env,
      REFRESH_QUEUE: queue,
      PRICE_ALERT_QUEUE: queue,
      STEAM_NEWS_QUEUE: queue,
    };
    const refresh = async (
      message: typeof listing | typeof detail,
      at: number,
      body: unknown,
      status = 200,
    ) => {
      const result = await refreshListingEntry(
        runtime,
        discoverAdapter,
        { ...message, sweepAt: at },
        async (entry) => {
          expect(entry.key).toBe(message.entry.key);
          return Response.json(body, { status });
        },
        () => at,
      );
      expect(result.storeCalls).toBe(1);
    };
    await env.DB.prepare(
      "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('discover', ?1, ?1)",
    )
      .bind(startedAt - DAY_MS)
      .run();

    await refresh(listing, startedAt, listingBody);
    await refresh(detail, detailAt, detailBody);
    await refresh(listing, confirmedAt, listingBody);
    expect((await priceHealth(env, confirmedAt)).discover.price_freshness).toBe("fresh");

    await refresh(detail, missingAt, { status: 404, message: "No value present" }, 404);
    const state = await env.DB.prepare(`
      SELECT signal.read_at, signal.signal_since, current.status,
             json_extract(checks.confirmed, '$."' || signal.product_id || '"') AS confirmed_at
      FROM listing_signal AS signal
      JOIN price_current AS current USING (store, region, product_id)
      JOIN price_check AS checks USING (store, region)
      WHERE signal.store = 'discover' AND signal.product_id = ?1 AND checks.check_key = ?2
    `)
      .bind(productId, listing.entry.key)
      .first();
    expect(state).toEqual({
      read_at: detailAt,
      signal_since: missingAt + 1,
      status: "priced",
      confirmed_at: confirmedAt,
    });
    expect((await priceHealth(env, missingAt)).discover.price_freshness).toBe("stale");
  });

  it("falls back to older confirmations and keeps exact eShop checks out of the summary times", async () => {
    const now = Date.UTC(2026, 11, 6, 12);
    const recent = now - HOUR_MS;
    const earlier = now - 2 * HOUR_MS;
    const listing = now - DAY_MS;
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, confirmed, confirmed_count)
        VALUES ('ea', 'us', 'latest', ?1, ?1, json_object('unpriced', ?1, 'boundary', ?3), 2),
               ('ea', 'us', 'older', ?2, ?2, json_object('still-priced', ?2), 1),
               ('eshop', 'gb', 'eshop:exact:gb', ?1, ?1, json_object('exact', ?1), 1),
               ('eshop', 'gb', 'eshop:listing:gb', ?3, ?3, '{}', 0)`).bind(
        recent,
        earlier,
        listing,
      ),
      env.DB.prepare(`INSERT INTO price_current
        (store, region, product_id, status, currency, initial_minor, final_minor, discount_percent,
         state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at)
        VALUES ('ea', 'us', 'unpriced', 'no_price', NULL, NULL, NULL, NULL, 'none', ?1, 'store_api', 'direct', 1, 'test', ?1),
               ('ea', 'us', 'boundary', 'priced', 'USD', 500, 500, 0, 'priced', ?1, 'store_api', 'direct', 1, 'test', ?1),
               ('ea', 'us', 'still-priced', 'priced', 'USD', 500, 500, 0, 'priced', ?1, 'store_api', 'direct', 1, 'test', ?1),
               ('eshop', 'gb', 'exact', 'priced', 'GBP', 500, 500, 0, 'priced', ?1, 'store_api', 'direct', 1, 'test', ?1)`).bind(
        recent,
      ),
    ]);
    try {
      const readSnapshot = async (at = now) => {
        await snapshotPriceFreshness(env, at);
        const object = await env.DATA.get("store-health/price-freshness-v2.json");
        return await object!.json<{
          observedAt: number;
          stores: string[];
          checks: { store: string; last_checked_at: number }[];
        }>();
      };
      const snapshot = await readSnapshot();
      expect(snapshot.stores).toEqual(expect.arrayContaining(["ea", "eshop"]));
      expect(await regionsWithoutFreshPrices(env.DB, "eshop", ["gb"], now)).toEqual(["gb"]);
      expect(Number.isSafeInteger(snapshot.observedAt)).toBe(true);
      expect(snapshot.checks.find(({ store }) => store === "eshop")).toEqual({
        store: "eshop",
        last_checked_at: listing,
        last_success_at: listing,
        earliest_success_at: listing,
      });

      await env.DB.batch([
        env.DB.prepare("DELETE FROM price_check WHERE store = 'ea' AND check_key = 'older'"),
        env.DB.prepare(
          "DELETE FROM price_check WHERE store = 'eshop' AND check_key = 'eshop:listing:gb'",
        ),
      ]);
      const after = await readSnapshot(now + 1);
      expect(after.stores).toContain("eshop");
      expect(after.stores).not.toContain("ea");
      expect(after.checks.some(({ store }) => store === "eshop")).toBe(false);

      await env.DB.prepare(`INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, confirmed, confirmed_count)
        VALUES ('eshop', 'gb', 'eshop:listing:gb', ?1, ?1, json_object('exact', ?1), 1)`)
        .bind(recent)
        .run();
      expect(await regionsWithoutFreshPrices(env.DB, "eshop", ["gb", "de"], now)).toEqual(["de"]);
    } finally {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM price_check WHERE store IN ('ea', 'eshop')"),
        env.DB.prepare("DELETE FROM price_current WHERE store IN ('ea', 'eshop')"),
      ]);
      await env.DATA.delete("store-health/price-freshness-v2.json");
    }
  });

  it("lists every adapter for operators and computes today's refresh success rate without seed work", async () => {
    const now = Date.UTC(2026, 11, 4, 12);
    const counters = {
      storeCalls: 2,
      productsChecked: 0,
      unchangedBodies: 0,
      changes: 0,
      rejected: 0,
      failures: 1,
      priceRowsWritten: 0,
      checkRowsWritten: 0,
      bookkeepingBatches: 4,
    };
    await addRefreshDay(env.DB, utcDay(now), "steam", "us", counters);
    await addRefreshDay(env.DB, utcDay(now), "steam", "seed", { ...counters, failures: 4 });
    await addRefreshDay(env.DB, utcDay(now - DAY_MS), "steam", "us", { ...counters, failures: 4 });
    const status = await operatorStoreStatus(env, now);
    expect(status.stores.map(({ store }) => store).sort()).toEqual(Object.keys(ADAPTERS).sort());
    expect(status.stores.find(({ store }) => store === "steam")).toMatchObject({
      current_route: "direct",
      home_line_reads_today: 0,
      refresh_attempts_today: 4,
      refresh_success_rate_today: 0.75,
    });
    expect(status.stores.find(({ store }) => store === "epic")).toMatchObject({
      current_route: "home_line",
      last_canary_pass_at: null,
      refresh_success_rate_today: null,
    });
    expect(status.stores.find(({ store }) => store === "fireflower")).toMatchObject({
      current_route: "direct",
    });
  });

  it("reads the price summary at most once per isolate per TTL", async () => {
    let batches = 0;
    const db = {
      prepare: (sql: string) => {
        expect(sql).not.toContain("price_check");
        return env.DB.prepare(sql);
      },
      batch: async (statements: D1PreparedStatement[]) => {
        batches += 1;
        return statements.map(() => ({ results: [] }));
      },
    } as unknown as D1Database;
    const t = 1_000_000_000_000;
    await cachedPriceHealth({ DB: db, DATA: env.DATA }, t);
    await cachedPriceHealth({ DB: db, DATA: env.DATA }, t + PRICE_HEALTH_TTL_MS - 1);
    expect(batches).toBe(1);
    await cachedPriceHealth({ DB: db, DATA: env.DATA }, t + PRICE_HEALTH_TTL_MS);
    expect(batches).toBe(2);
  });

  it("never reuses a failed or in-flight read: overlapping misses each read, a failure is not cached", async () => {
    let calls = 0;
    const db = {
      prepare: (sql: string) => env.DB.prepare(sql),
      batch: async (statements: D1PreparedStatement[]) => {
        calls += 1;
        if (calls === 1) throw new Error("D1 down");
        return statements.map(() => ({ results: [] }));
      },
    } as unknown as D1Database;
    const t = 2_000_000_000_000;
    const [failed, ok] = await Promise.allSettled([
      cachedPriceHealth({ DB: db, DATA: env.DATA }, t),
      cachedPriceHealth({ DB: db, DATA: env.DATA }, t),
    ]);
    expect(failed.status).toBe("rejected");
    expect(ok.status).toBe("fulfilled");
    await expect(cachedPriceHealth({ DB: db, DATA: env.DATA }, t + 1)).resolves.toBeDefined();
    expect(calls).toBe(2);
  });

  it("returns a reference ID and 503 when the database query fails", async () => {
    const response = await worker.fetch(
      new Request(healthUrl),
      { ...env, DB: env.UNMIGRATED_DB },
      createExecutionContext(),
    );

    expect(response.status).toBe(503);
    const referenceId = response.headers.get("X-Request-Id");
    expect(referenceId).toMatch(/^[a-f0-9-]{36}$/);
    expect(await response.json()).toEqual({
      error: {
        code: "database_unavailable",
        message: "Database health check failed",
        referenceId,
        help: "https://game-data-api.test/docs#error-database_unavailable",
      },
    });
  });
});

it("returns JSON and a reference ID for unknown routes", async () => {
  const response = await exports.default.fetch("https://game-data-api.test/no-such-page");

  expect(response.status).toBe(404);
  const referenceId = response.headers.get("X-Request-Id");
  expect(referenceId).toMatch(/^[a-f0-9-]{36}$/);
  expect(await response.json()).toEqual({
    error: {
      code: "not_found",
      message: "Route not found",
      referenceId,
      help: "https://game-data-api.test/docs#error-not_found",
    },
  });
});

it("allows only GET on the health route", async () => {
  const response = await exports.default.fetch(healthUrl, { method: "POST" });

  expect(response.status).toBe(405);
  expect(response.headers.get("Allow")).toBe("GET");
  expect(await response.json()).toMatchObject({ error: { code: "method_not_allowed" } });
});
