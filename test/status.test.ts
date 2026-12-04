import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { routes } from "../src/api";
import worker from "../src/index";
import { snapshotPriceFreshness } from "../src/prices/overview";
import { refreshEndpointStatus } from "../src/status/metrics";
import { call, migrate } from "./helpers";

it("keeps the production page and its links dormant until enabled", async () => {
  const live = { ...env, KEY_ENV: "live" } as const;
  const get = (path: string) => worker.fetch(new Request(`https://game-data-api.test${path}`), live, createExecutionContext());
  expect((await get("/status")).status).toBe(404);
  expect((await get("/v1/status")).status).toBe(404);
  expect(await (await get("/docs")).text()).not.toContain('href="/status"');
  expect(await (await get("/v1/openapi.json")).json()).toMatchObject({ paths: expect.not.objectContaining({ "/v1/status": expect.anything() }) });
});

it("reports both status sources unavailable when their reads fail", async () => {
  const unavailable = {
    ...env, KEY_ENV: "live", PUBLIC_STATUS: "on", DB: env.UNMIGRATED_DB,
    DATA: { get: async () => { throw new Error("R2 unavailable"); } } as unknown as R2Bucket,
  } as const;
  const get = (path: string) => worker.fetch(new Request(`https://game-data-api.test${path}`), unavailable, createExecutionContext());
  const json = await get("/v1/status");
  expect(json.status).toBe(503);
  expect(await json.json()).toMatchObject({ stores: null, window_start: null, window_end: null });
  const page = await get("/status");
  expect(page.status).toBe(503);
  const body = await page.text();
  expect(body).toContain("Endpoint measurements are currently unavailable.");
  expect(body).toContain("Store freshness is currently unavailable.");
});

it("publishes D1 freshness and only aggregates of invocation logs", { timeout: 15_000 }, async () => {
  await migrate();
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO price_check (store, region, check_key, checked_at, last_success_at) VALUES ('steam', 'us', 'bucket:1', ?, ?)").bind(now, now),
    env.DB.prepare("INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES ('steam', ?, ?, ?, 6, 6, ?)").bind(now, now, now, now),
  ]);
  await snapshotPriceFreshness(env, now);
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body));
    const { filters, calculations } = request.parameters;
    expect(request.dry).toBe(true);
    expect(request.view).toBe("calculations");
    expect(filters).toContainEqual({ key: "$metadata.service", operation: "eq", value: "game-data-api-staging", type: "string" });
    if (calculations.length === 1) {
      for (const value of ["canceled", "responseStreamDisconnected"]) {
        expect(filters).toContainEqual({ key: "$workers.outcome", operation: "neq", value, type: "string" });
      }
    }
    const path = filters.find((filter: { operation: string }) => filter.operation === "regex")?.value;
    if (path === "^/v1/prices/[^/]+$") {
      expect(filters).toContainEqual({ key: "$workers.event.path", operation: "neq", value: "/v1/prices/status", type: "string" });
    }
    const count = path === "^/v1/health$" ? calculations.length === 2 ? 19 : 1 : 0;
    return Response.json({ success: true, result: { calculations: calculations.map(({ alias }: { alias: string }) => ({
      alias, aggregates: [{ value: alias === "latency" && count > 0 ? 123 : count, count }],
    })) } });
  });
  const statusEnv = { ...env, CF_ACCOUNT_ID: "analytics-account", CF_STATUS_LOGS_TOKEN: "test-token", METERING_DATASET: "game_data_api_staging_metering" };
  await refreshEndpointStatus(statusEnv, now, routes, fetcher);
  const result = await call("/v1/status");
  expect(result.status).toBe(200);
  expect(result.headers.get("Cache-Control")).toBe("no-store");
  const body = await result.json();
  expect(body).toMatchObject({
    endpoints: expect.arrayContaining([
      { method: "GET", path: "/v1/health", uptime_pct: 95, p95_latency_ms: 123 },
      { method: "GET", path: "/v1/plans", uptime_pct: null, p95_latency_ms: null },
    ]),
    stores: expect.arrayContaining([
      { store: "steam", active: true, last_success_at: new Date(now).toISOString(), canary: "passing", canary_checked_at: new Date(now).toISOString() },
      { store: "gog", active: false, last_success_at: null, canary: "pending", canary_checked_at: null },
    ]),
  });
  expect(await (await call("/status")).text()).toContain("95.00%");
  expect(await (await call("/docs")).text()).toContain('href="/status"');
  expect(await (await call("/signup", { method: "POST" })).text()).toContain('href="/status"');
  expect(JSON.stringify(body)).not.toContain("test-token");
  expect(JSON.stringify(body)).not.toContain('"requests"');

  fetcher.mockImplementation(async () => new Response(null, { status: 429 }));
  await expect(refreshEndpointStatus(statusEnv, now + 3_600_000, routes, fetcher)).rejects.toThrow("HTTP 429");
  expect(await (await call("/v1/status")).json()).toEqual(body);
});
