import { applyD1Migrations, createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { version } from "../package.json";
import worker from "../src/index";
import { cachedPriceHealth, priceHealth, PRICE_HEALTH_TTL_MS } from "../src/prices/overview";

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
    expect(prices.steam).toEqual({
      route: "store_api",
      fetch_step: "direct",
      state: "ok",
      last_checked_at: null,
      last_success_at: null,
      canary: { status: "pending", last_run_at: null, last_pass_at: null, streak_started_at: null, streak_runs: 0, gate_opened_at: null },
    });
    expect(rest).toEqual({
      version,
      commit: "local",
      d1Reachable: true,
      catalog: {
        steam: { status: "pending", last_completed_at: null, mapped_count: null },
        gog: { status: "pending", last_completed_at: null, mapped_count: null },
        igdb: { status: "disabled: no credentials" },
      },
      igdbDump: { status: "disabled: no credentials" },
      // Billing is on in tests; no Stripe event has verified the webhook secret here.
      billing: { mode: "test", deploy: "local", webhook: "unverified" },
    });
  });

  it("reports per-store price freshness, canary gate and back-off without prices or failure text", async () => {
    const t = Date.UTC(2026, 11, 3, 6);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO price_check (store, region, check_key, checked_at, last_success_at) VALUES ('steam', 'us', 'bucket:1', ?1, ?1), ('steam', 'gb', 'bucket:1', ?2, ?3)")
        .bind(t, t + 60_000, t - 60_000),
      // Reachable failing state: the gate opened on an earlier pass, then the latest run failed
      // (which clears the streak).
      env.DB.prepare("INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, last_failure, runs, passes, enabled_at) VALUES ('steam', NULL, ?1, ?2, 'secret detail', 6, 5, ?2)")
        .bind(t, t - 6 * 3_600_000),
      env.DB.prepare("INSERT INTO store_health (store, state, consecutive_blocks, blocked_until, updated_at) VALUES ('steam', 'blocked', 1, ?1, ?2)")
        .bind(Date.now() + 900_000, t),
    ]);
    try {
      const body = { prices: (await priceHealth(env, Date.now())) as Record<string, Record<string, unknown>> };
      expect(body.prices.steam).toEqual({
        route: "store_api",
        fetch_step: "direct",
        state: "blocked",
        blocked_until: expect.any(String),
        last_checked_at: new Date(t + 60_000).toISOString(),
        last_success_at: new Date(t).toISOString(),
        canary: {
          status: "failing",
          last_run_at: new Date(t).toISOString(),
          last_pass_at: new Date(t - 6 * 3_600_000).toISOString(),
          streak_started_at: null,
          streak_runs: 0,
          gate_opened_at: new Date(t - 6 * 3_600_000).toISOString(),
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

  it("reads the price summary at most once per isolate per TTL", async () => {
    let batches = 0;
    const db = {
      prepare: () => ({}),
      batch: async () => {
        batches += 1;
        return [{ results: [] }, { results: [] }, { results: [] }];
      },
    } as unknown as D1Database;
    const t = 1_000_000_000_000;
    await cachedPriceHealth({ DB: db }, t);
    await cachedPriceHealth({ DB: db }, t + PRICE_HEALTH_TTL_MS - 1);
    expect(batches).toBe(1);
    await cachedPriceHealth({ DB: db }, t + PRICE_HEALTH_TTL_MS);
    expect(batches).toBe(2);
  });

  it("never reuses a failed or in-flight read: overlapping misses each read, a failure is not cached", async () => {
    let calls = 0;
    const db = {
      prepare: () => ({}),
      batch: async () => {
        calls += 1;
        if (calls === 1) throw new Error("D1 down");
        return [{ results: [] }, { results: [] }, { results: [] }];
      },
    } as unknown as D1Database;
    const t = 2_000_000_000_000;
    const [failed, ok] = await Promise.allSettled([cachedPriceHealth({ DB: db }, t), cachedPriceHealth({ DB: db }, t)]);
    expect(failed.status).toBe("rejected");
    expect(ok.status).toBe("fulfilled");
    await expect(cachedPriceHealth({ DB: db }, t + 1)).resolves.toBeDefined();
    expect(calls).toBe(2);
  });

  it("returns a reference ID and 503 when the database query fails", async () => {
    const response = await worker.fetch(new Request(healthUrl), { ...env, DB: env.UNMIGRATED_DB }, createExecutionContext());

    expect(response.status).toBe(503);
    const referenceId = response.headers.get("X-Request-Id");
    expect(referenceId).toMatch(/^[a-f0-9-]{36}$/);
    expect(await response.json()).toEqual({
      error: {
        code: "database_unavailable", message: "Database health check failed", referenceId,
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
      code: "not_found", message: "Route not found", referenceId,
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
