import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { routes } from "../src/api";
import worker from "../src/index";
import { snapshotPriceFreshness } from "../src/prices/overview";
import { refreshEndpointStatus, statusOperations } from "../src/status/metrics";
import { call, migrate } from "./helpers";

const statusEnv = () => ({
  ...env, CF_ACCOUNT_ID: "analytics-account", CF_STATUS_LOGS_TOKEN: "test-token", METERING_DATASET: "game_data_api_staging_metering",
});

function emptyAggregates(init?: RequestInit) {
  const { calculations, groupBys } = JSON.parse(String(init?.body)).parameters;
  return Response.json({ success: true, result: { calculations: calculations.map(({ alias }: { alias: string }) => ({
    alias, aggregates: groupBys ? [] : [{ value: 0, count: 0 }],
  })) } });
}

it("includes paid news in endpoint metrics only when enabled", () => {
  const operation = { method: "GET", path: "/v1/games/{id}/news" };
  expect(statusOperations({ ...statusEnv(), NEWS_PAID_READ: "off" })).not.toContainEqual(operation);
  expect(statusOperations({ ...statusEnv(), NEWS_PAID_READ: "on" })).toContainEqual(operation);
});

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

it("shows the staging PSN back-off alongside fresh prices and a passing canary", async () => {
  await migrate();
  const lastSuccess = "2026-12-05T02:02:27.450Z";
  const blockedUntil = "2026-12-05T03:02:27.311Z";
  const enabledAt = Date.parse("2026-12-04T01:08:06.763Z");
  const snapshotAt = Date.parse("2026-12-05T02:07:00.000Z");
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, enabled_at)
      VALUES ('psn', ?1, ?2, ?2, ?1), ('steam', ?1, ?2, ?2, ?1), ('gog', ?1, ?2, ?2, ?1), ('xbox', ?2, ?2, ?2, ?2)`).bind(enabledAt, snapshotAt),
    env.DB.prepare(`INSERT INTO store_health (store, state, consecutive_blocks, blocked_until, updated_at)
      VALUES ('psn', 'blocked', 2, ?1, ?2)`).bind(Date.parse(blockedUntil), Date.parse(lastSuccess)),
  ]);
  const fixture = {
    ...env,
    DATA: { get: async (key: string) => key === "store-health/price-freshness.json" ? Response.json({
      at: snapshotAt,
      stores: ["psn", "steam"],
      checks: ["psn", "steam"].map((store) => ({
        store, last_checked_at: Date.parse(lastSuccess), last_success_at: Date.parse(lastSuccess), earliest_success_at: enabledAt,
      })),
    }) : null } as unknown as R2Bucket,
  };
  const get = (path: string) => worker.fetch(new Request(`https://game-data-api.test${path}`), fixture, createExecutionContext());
  const row = (body: string, store: string) => body.match(new RegExp(`<tr><th scope="row">${store}\\b[\\s\\S]*?</tr>`))?.[0];
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(blockedUntil) - 30_000);
  try {
    const page = await get("/status");
    expect(page.status).toBe(200);
    const body = await page.text();
    expect(row(body, "psn")).toContain(`Paused until <time datetime="${blockedUntil}">2026-12-05 03:02 UTC</time>`);
    expect(row(body, "psn")).toContain(`<td>Fresh</td><td><time datetime="${lastSuccess}">2026-12-05 02:02 UTC</time></td><td>passing</td>`);
    expect(row(body, "steam")).toContain("<td>No active back-off</td>");
    expect(row(body, "steam")).toContain("<td>Fresh</td>");
    expect(row(body, "gog")).toContain("<td>Stale</td>");
    expect(row(body, "xbox")).toContain("<td>Warming up</td>");
    expect(row(body, "epic")).toContain("(awaiting launch)");
    expect(row(body, "epic")).toContain("<td>Pending</td><td>Awaiting first collect</td>");
    const status = await (await get("/v1/status")).json<{ stores: { store: string }[] }>();
    expect(status.stores.find(({ store }) => store === "psn")).toEqual({
      store: "psn", active: true, last_success_at: lastSuccess, canary: "passing", canary_checked_at: new Date(snapshotAt).toISOString(),
    });

    now.mockReturnValue(Date.parse(blockedUntil));
    expect(row(await (await get("/status")).text(), "psn")).toContain("<td>No active back-off</td>");

    now.mockReturnValue(snapshotAt + 2 * 3_600_000);
    expect(row(await (await get("/status")).text(), "psn")).toContain(`<td>Unavailable</td><td><time datetime="${lastSuccess}">`);
  } finally {
    now.mockRestore();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM store_canary WHERE store IN ('psn', 'steam', 'gog', 'xbox')"),
      env.DB.prepare("DELETE FROM store_health WHERE store = 'psn'"),
    ]);
  }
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
    const { filters, calculations, groupBys } = request.parameters;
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
    if (groupBys) {
      expect(groupBys).toEqual([{ type: "string", value: "$workers.event.path" }]);
      const paths = filters.find((filter: { operation: string }) => filter.operation === "in").value.split(",");
      expect(request.limit).toBe(paths.length);
      const health = { value: 1, count: 1, groups: [{ key: "$workers.event.path", value: "/v1/health" }] };
      return Response.json({ success: true, result: {
        calculations: [{ alias: "requests", aggregates: paths.includes("/v1/health") ? [health] : [] }],
      } });
    }
    const count = path === "^/v1/health$" ? 19 : 0;
    return Response.json({ success: true, result: { calculations: calculations.map(({ alias }: { alias: string }) => ({
      alias, aggregates: [{ value: alias === "latency" && count > 0 ? 123 : count, count }],
    })) } });
  });
  await refreshEndpointStatus(statusEnv(), now, routes, fetcher);
  const result = await call("/v1/status");
  expect(result.status).toBe(200);
  expect(result.headers.get("Cache-Control")).toBe("no-store");
  const body = await result.json();
  const queries = fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  const operationCount = statusOperations(statusEnv()).length;
  expect(queries.filter(({ parameters }) => parameters.calculations.length === 2)).toHaveLength(operationCount);
  expect(queries.filter(({ parameters }) => parameters.groupBys)).toHaveLength(2);
  expect(queries.length).toBeLessThan(2 * operationCount);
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
  fetcher.mockClear();
  await expect(refreshEndpointStatus(statusEnv(), now + 3_600_000, routes, fetcher)).rejects.toThrow("HTTP 429");
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect(await (await call("/v1/status")).json()).toEqual(body);
});

it("refills a free query slot while the other queries are still running", async () => {
  const blocked = Promise.withResolvers<void>();
  const refilled = Promise.withResolvers<void>();
  let calls = 0;
  let active = 0;
  let peak = 0;
  const refresh = refreshEndpointStatus(statusEnv(), Date.now(), routes, async (_url, init) => {
    const callNumber = ++calls;
    peak = Math.max(peak, ++active);
    if (callNumber === 5) refilled.resolve();
    if (callNumber <= 3 || callNumber === 5) await blocked.promise;
    active--;
    return emptyAggregates(init);
  });
  await refilled.promise;
  expect(active).toBe(4);
  blocked.resolve();
  await refresh;
  expect(peak).toBe(4);
});

it("keeps the query retry budget and cancels throttled bodies", async () => {
  let attempts = 0;
  const cancel = vi.fn();
  let firstBody: RequestInit["body"];
  const distinct = new Set<RequestInit["body"]>();
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    distinct.add(init?.body);
    firstBody ??= init?.body;
    if (init?.body === firstBody && ++attempts <= 2) {
      return new Response(new ReadableStream({ cancel }), { status: 429, headers: { "Retry-After": "1" } });
    }
    return emptyAggregates(init);
  });
  await refreshEndpointStatus(statusEnv(), Date.now(), routes, fetcher);
  expect(attempts).toBe(3);
  expect(cancel).toHaveBeenCalledTimes(2);
  expect(fetcher).toHaveBeenCalledTimes(distinct.size + 2);
});

it("starts no further requests and publishes no snapshot after the deadline", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (fetcher.mock.calls.length === 4) clock.mockReturnValue(now + 5 * 60_000);
    return emptyAggregates(init);
  });
  const put = vi.fn();
  const DATA = { head: async () => null, put } as unknown as R2Bucket;
  try {
    await expect(refreshEndpointStatus({ ...statusEnv(), DATA }, now, routes, fetcher)).rejects.toThrow("time budget");
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(put).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

it("preserves the prior snapshot if telemetry returns a failure count for an unrequested path", async () => {
  const put = vi.fn();
  const DATA = { head: async () => ({ customMetadata: { end: "1" } }), put } as unknown as R2Bucket;
  const refresh = refreshEndpointStatus({ ...statusEnv(), DATA }, Date.now(), routes, async (_url, init) => {
    if (!JSON.parse(String(init?.body)).parameters.groupBys) return emptyAggregates(init);
    return Response.json({ success: true, result: { calculations: [{
      alias: "requests", aggregates: [{ value: 1, groups: [{ key: "$workers.event.path", value: "/other" }] }],
    }] } });
  });
  await expect(refresh).rejects.toThrow("Invalid grouped status log aggregate");
  expect(put).not.toHaveBeenCalled();
});

it("keeps the newer snapshot when an older cron slot finishes last", async () => {
  const now = Date.now();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const older = refreshEndpointStatus(statusEnv(), now, routes, async (_url, init) => {
    started.resolve();
    await resume.promise;
    return emptyAggregates(init);
  });
  await started.promise;
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => emptyAggregates(init));
  await refreshEndpointStatus(statusEnv(), now + 3_600_000, routes, fetcher);
  resume.resolve();
  await older;
  expect((await env.DATA.head("status/endpoints-v1.json"))?.customMetadata?.end).toBe(String(now + 3_300_000));
  fetcher.mockClear();
  await refreshEndpointStatus(statusEnv(), now + 3_600_000, routes, fetcher);
  expect(fetcher).not.toHaveBeenCalled();
});
