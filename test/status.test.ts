import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { routes } from "../src/api";
import worker from "../src/index";
import { ADAPTERS } from "../src/prices/engine";
import { cachedPriceHealth, snapshotPriceFreshness } from "../src/prices/overview";
import { storeLaunchState } from "../src/site/status";
import { refreshEndpointStatus, statusOperations } from "../src/status/metrics";
import { call, migrate } from "./helpers";

const statusEnv = () => ({
  ...env,
  CF_ACCOUNT_ID: "analytics-account",
  CF_STATUS_LOGS_TOKEN: "test-token",
  METERING_DATASET: "game_data_api_staging_metering",
});
const analyticsEnv = () => ({ ...statusEnv(), CF_ANALYTICS_TOKEN: "analytics-token" });
const ANALYTICS_URL =
  "https://api.cloudflare.com/client/v4/accounts/analytics-account/analytics_engine/sql";
const isAnalytics = (url: RequestInfo | URL) => String(url).includes("/analytics_engine/sql");
const braces = (pattern: string) => pattern.replace(/:(\w+)/g, "{$1}");
const keyedOperations = () => {
  const keyed = new Set(
    routes
      .filter((route) => route.auth === "key")
      .map((route) => `${route.method} ${braces(route.pattern)}`),
  );
  return statusOperations(statusEnv()).filter(({ method, path }) => keyed.has(`${method} ${path}`));
};

function emptyAggregates(init?: RequestInit) {
  const { calculations, groupBys } = JSON.parse(String(init?.body)).parameters;
  return Response.json({
    success: true,
    result: {
      calculations: calculations.map(({ alias }: { alias: string }) => ({
        alias,
        aggregates: groupBys ? [] : [{ value: 0, count: 0 }],
      })),
    },
  });
}

it("includes paid news in endpoint metrics only when enabled", () => {
  const operation = { method: "GET", path: "/v1/games/{id}/news" };
  expect(statusOperations({ ...statusEnv(), NEWS_PAID_READ: "off" })).not.toContainEqual(operation);
  expect(statusOperations({ ...statusEnv(), NEWS_PAID_READ: "on" })).toContainEqual(operation);
});

it("keeps the production page and its links dormant until enabled", async () => {
  const live = { ...env, KEY_ENV: "live" } as const;
  const get = (path: string) =>
    worker.fetch(new Request(`https://game-data-api.test${path}`), live, createExecutionContext());
  expect((await get("/status")).status).toBe(404);
  expect((await get("/v1/status")).status).toBe(404);
  expect(await (await get("/docs")).text()).not.toContain('href="/status"');
  expect(await (await get("/v1/openapi.json")).json()).toMatchObject({
    paths: expect.not.objectContaining({ "/v1/status": expect.anything() }),
  });
});

it("reports both status sources unavailable when their reads fail", async () => {
  const unavailable = {
    ...env,
    KEY_ENV: "live",
    PUBLIC_STATUS: "on",
    DB: env.UNMIGRATED_DB,
    DATA: {
      get: async () => {
        throw new Error("R2 unavailable");
      },
    } as unknown as R2Bucket,
  } as const;
  const get = (path: string) =>
    worker.fetch(
      new Request(`https://game-data-api.test${path}`),
      unavailable,
      createExecutionContext(),
    );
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
      VALUES ('psn', ?1, ?2, ?2, ?1), ('steam', ?1, ?2, ?2, ?1), ('gog', ?1, ?2, ?2, ?1), ('xbox', ?2, ?2, ?2, ?2)`).bind(
      enabledAt,
      snapshotAt,
    ),
    env.DB.prepare(`INSERT INTO store_health (store, state, consecutive_blocks, blocked_until, updated_at)
      VALUES ('psn', 'blocked', 2, ?1, ?2)`).bind(
      Date.parse(blockedUntil),
      Date.parse(lastSuccess),
    ),
  ]);
  const fixture = {
    ...env,
    DATA: {
      get: async (key: string) =>
        key === "store-health/price-freshness-v2.json"
          ? Response.json({
              at: snapshotAt,
              stores: ["psn", "steam"],
              checks: ["psn", "steam"].map((store) => ({
                store,
                last_checked_at: Date.parse(lastSuccess),
                last_success_at: Date.parse(lastSuccess),
                earliest_success_at: enabledAt,
              })),
            })
          : null,
    } as unknown as R2Bucket,
  };
  const get = (path: string) =>
    worker.fetch(
      new Request(`https://game-data-api.test${path}`),
      fixture,
      createExecutionContext(),
    );
  const row = (body: string, store: string) =>
    body.match(new RegExp(`<tr><th scope="row">${store}\\b[\\s\\S]*?</tr>`))?.[0];
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(blockedUntil) - 30_000);
  try {
    const page = await get("/status");
    expect(page.status).toBe(200);
    const body = await page.text();
    expect(row(body, "psn")).toContain(
      `Paused until <time datetime="${blockedUntil}">2026-12-05 03:02 UTC</time>`,
    );
    expect(row(body, "psn")).toContain(
      `<td>Fresh</td><td><time datetime="${lastSuccess}">2026-12-05 02:02 UTC</time></td><td>passing</td>`,
    );
    expect(row(body, "steam")).toContain("<td>No active back-off</td>");
    expect(row(body, "steam")).toContain("<td>Fresh</td>");
    expect(row(body, "gog")).toContain("<td>Stale</td>");
    expect(row(body, "xbox")).toContain("<td>Warming up</td>");
    expect(row(body, "epic")).toContain("(awaiting launch)");
    expect(row(body, "epic")).toContain("<td>Pending</td><td>Awaiting first collect</td>");
    const status = await (await get("/v1/status")).json<{ stores: { store: string }[] }>();
    expect(status.stores.find(({ store }) => store === "psn")).toEqual({
      store: "psn",
      active: true,
      last_success_at: lastSuccess,
      canary: "passing",
      canary_checked_at: new Date(snapshotAt).toISOString(),
    });

    now.mockReturnValue(Date.parse(blockedUntil));
    expect(row(await (await get("/status")).text(), "psn")).toContain(
      "<td>No active back-off</td>",
    );

    now.mockReturnValue(snapshotAt + 2 * 3_600_000);
    expect(row(await (await get("/status")).text(), "psn")).toContain(
      `<td>Unavailable</td><td><time datetime="${lastSuccess}">`,
    );
  } finally {
    now.mockRestore();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM store_canary WHERE store IN ('psn', 'steam', 'gog', 'xbox')"),
      env.DB.prepare("DELETE FROM store_health WHERE store = 'psn'"),
    ]);
  }
});

it(
  "publishes D1 freshness and only aggregates of invocation logs",
  { timeout: 15_000 },
  async () => {
    await migrate();
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO price_check (store, region, check_key, checked_at, last_success_at) VALUES ('steam', 'us', 'bucket:1', ?, ?)",
      ).bind(now, now),
      env.DB.prepare(
        "INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES ('steam', ?, ?, ?, 6, 6, ?)",
      ).bind(now, now, now, now),
    ]);
    await snapshotPriceFreshness(env, now);
    const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (isAnalytics(url)) {
        expect(url).toBe(ANALYTICS_URL);
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer analytics-token");
        return Response.json({
          data: [
            { method: "GET", route: "/v1/games/:id", requests: "40", durationP95Ms: "87.5" },
            { method: "GET", route: "/v1/prices/:store", requests: "12", durationP95Ms: 410 },
            {
              method: "POST",
              route: "/v1/not-a-status-route",
              requests: "3",
              durationP95Ms: 9_999,
            },
          ],
        });
      }
      const request = JSON.parse(String(init?.body));
      const { filters, calculations, groupBys } = request.parameters;
      expect(request.dry).toBe(true);
      expect(request.view).toBe("calculations");
      expect(filters).toContainEqual({
        key: "$metadata.service",
        operation: "eq",
        value: "game-data-api-staging",
        type: "string",
      });
      if (
        calculations.length === 1 &&
        !filters.some((filter: { operation: string }) => filter.operation === "gte")
      ) {
        for (const value of ["canceled", "responseStreamDisconnected"]) {
          expect(filters).toContainEqual({
            key: "$workers.outcome",
            operation: "neq",
            value,
            type: "string",
          });
        }
      }
      const path = filters.find(
        (filter: { operation: string }) => filter.operation === "regex",
      )?.value;
      if (path === "^/v1/prices/[^/]+$") {
        expect(filters).toContainEqual({
          key: "$workers.event.path",
          operation: "neq",
          value: "/v1/prices/status",
          type: "string",
        });
      }
      if (groupBys) {
        expect(groupBys).toEqual([{ type: "string", value: "$workers.event.path" }]);
        const paths = filters
          .find((filter: { operation: string }) => filter.operation === "in")
          .value.split(",");
        expect(request.limit).toBe(paths.length);
        const health = {
          value: 1,
          count: 1,
          groups: [{ key: "$workers.event.path", value: "/v1/health" }],
        };
        return Response.json({
          success: true,
          result: {
            calculations: [
              { alias: "requests", aggregates: paths.includes("/v1/health") ? [health] : [] },
            ],
          },
        });
      }
      const count = path === "^/v1/health$" ? 19 : 0;
      return Response.json({
        success: true,
        result: {
          calculations: calculations.map(({ alias }: { alias: string }) => ({
            alias,
            aggregates: [{ value: alias === "latency" && count > 0 ? 123 : count, count }],
          })),
        },
      });
    });
    await refreshEndpointStatus(analyticsEnv(), now, routes, fetcher);
    const result = await call("/v1/status");
    expect(result.status).toBe(200);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    const body = await result.json();
    const operationCount = statusOperations(statusEnv()).length;
    const queries = fetcher.mock.calls
      .filter(([url]) => !isAnalytics(url))
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(queries.filter(({ parameters }) => parameters.calculations.length === 2)).toHaveLength(
      operationCount - keyedOperations().length,
    );
    expect(queries.filter(({ parameters }) => parameters.groupBys)).toHaveLength(2);
    expect(fetcher.mock.calls.filter(([url]) => isAnalytics(url))).toHaveLength(1);
    expect(fetcher.mock.calls.length).toBeLessThan(2 * operationCount);
    expect(body).toMatchObject({
      endpoints: expect.arrayContaining([
        { method: "GET", path: "/v1/health", uptime_pct: 95, p95_latency_ms: 123 },
        { method: "GET", path: "/v1/plans", uptime_pct: null, p95_latency_ms: null },
        { method: "GET", path: "/v1/games/{id}", uptime_pct: null, p95_latency_ms: 87.5 },
        { method: "GET", path: "/v1/prices/{store}", uptime_pct: null, p95_latency_ms: 410 },
        { method: "GET", path: "/v1/deals", uptime_pct: null, p95_latency_ms: null },
      ]),
      stores: expect.arrayContaining([
        {
          store: "steam",
          active: true,
          last_success_at: new Date(now).toISOString(),
          canary: "passing",
          canary_checked_at: new Date(now).toISOString(),
        },
        {
          store: "gog",
          active: false,
          last_success_at: null,
          canary: "pending",
          canary_checked_at: null,
        },
      ]),
    });
    expect(await (await call("/status")).text()).toContain("95.00%");
    expect(await (await call("/docs")).text()).toContain('href="/status"');
    expect(await (await call("/signup", { method: "POST" })).text()).toContain('href="/status"');
    expect(JSON.stringify(body)).not.toContain("test-token");
    expect(JSON.stringify(body)).not.toContain('"requests"');

    fetcher.mockImplementation(async () => new Response(null, { status: 429 }));
    fetcher.mockClear();
    await expect(
      refreshEndpointStatus(analyticsEnv(), now + 3_600_000, routes, fetcher),
    ).rejects.toThrow("HTTP 429");
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(await (await call("/v1/status")).json()).toEqual(body);
  },
);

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
      return new Response(new ReadableStream({ cancel }), {
        status: 429,
        headers: { "Retry-After": "1" },
      });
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
    await expect(
      refreshEndpointStatus({ ...statusEnv(), DATA }, now, routes, fetcher),
    ).rejects.toThrow("time budget");
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(put).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

it("preserves the prior snapshot if telemetry returns a failure count for an unrequested path", async () => {
  const put = vi.fn();
  const DATA = { head: async () => ({ customMetadata: { end: "1" } }), put } as unknown as R2Bucket;
  const refresh = refreshEndpointStatus(
    { ...statusEnv(), DATA },
    Date.now(),
    routes,
    async (_url, init) => {
      if (!JSON.parse(String(init?.body)).parameters.groupBys) return emptyAggregates(init);
      return Response.json({
        success: true,
        result: {
          calculations: [
            {
              alias: "requests",
              aggregates: [{ value: 1, groups: [{ key: "$workers.event.path", value: "/other" }] }],
            },
          ],
        },
      });
    },
  );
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
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) =>
    emptyAggregates(init),
  );
  await refreshEndpointStatus(statusEnv(), now + 3_600_000, routes, fetcher);
  resume.resolve();
  await older;
  expect((await env.DATA.head("status/endpoints-v1.json"))?.customMetadata?.end).toBe(
    String(now + 3_300_000),
  );
  fetcher.mockClear();
  await refreshEndpointStatus(statusEnv(), now + 3_600_000, routes, fetcher);
  expect(fetcher).not.toHaveBeenCalled();
});

const analyticsRows = (data: unknown[]) => async (url: RequestInfo | URL, init?: RequestInit) =>
  isAnalytics(url) ? Response.json({ data }) : emptyAggregates(init);

function snapshotBucket() {
  let stored: { payload: string; end: string } | undefined;
  const DATA = {
    head: async () => (stored ? { etag: "e", customMetadata: { end: stored.end } } : null),
    put: async (_key: string, payload: string, options: R2PutOptions) => {
      stored = { payload, end: options.customMetadata!.end };
      return {};
    },
  } as unknown as R2Bucket;
  const endpoints = () =>
    (
      JSON.parse(stored!.payload) as {
        endpoints: { path: string; p95_latency_ms: number | null }[];
      }
    ).endpoints;
  return {
    DATA,
    endpoints,
    p95: (path: string) => endpoints().find((endpoint) => endpoint.path === path)?.p95_latency_ms,
  };
}

it("maps every status operation to a log route or a metered keyed route", () => {
  const known = new Set(routes.map((route) => `${route.method} ${braces(route.pattern)}`));
  for (const { method, path } of statusOperations(statusEnv()))
    expect(known, `${method} ${path}`).toContain(`${method} ${path}`);
  expect(keyedOperations().map(({ path }) => path)).toEqual(
    expect.arrayContaining(["/v1/games/{id}", "/v1/deals", "/v1/prices/{store}"]),
  );
  expect(keyedOperations().map(({ path }) => path)).not.toContain("/v1/health");
});

it("reads keyed p95 from the metering dataset for the snapshot window, not from Workers wall time", async () => {
  const now = Date.parse("2026-12-05T20:07:00.000Z");
  const wallTimePaths: string[] = [];
  const bucket = snapshotBucket();
  const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (isAnalytics(url)) {
      return Response.json({
        data: [{ method: "GET", route: "/v1/games/:id", requests: "2", durationP95Ms: "61.25" }],
      });
    }
    const { filters, calculations } = JSON.parse(String(init?.body)).parameters;
    if (calculations.some(({ key }: { key?: string }) => key === "$workers.wallTimeMs")) {
      wallTimePaths.push(
        filters.find((filter: { operation: string }) => filter.operation === "regex")?.value,
      );
    }
    return emptyAggregates(init);
  });
  await refreshEndpointStatus({ ...analyticsEnv(), DATA: bucket.DATA }, now, routes, fetcher);
  const [url, init] = fetcher.mock.calls.find(([target]) => isAnalytics(target))!;
  expect(url).toBe(ANALYTICS_URL);
  const sql = String(init?.body);
  expect(sql).toContain("FROM game_data_api_staging_metering");
  expect(sql).toContain("blob4 = 'ok'");
  expect(sql).toContain("double5 > 0");
  expect(sql).toContain("quantileExactWeighted(0.95)(double5, _sample_interval)");
  expect(sql).toContain(
    "timestamp >= toDateTime('2026-12-04 20:02:00') AND timestamp < toDateTime('2026-12-05 20:02:00')",
  );
  expect(wallTimePaths).toContain("^/v1/health$");
  expect(wallTimePaths.some((path) => /games|deals|prices/.test(path))).toBe(false);
  expect(bucket.p95("/v1/games/{id}")).toBe(61.25);
});

it("shows no latency for a keyed endpoint without metered traffic", async () => {
  const bucket = snapshotBucket();
  await refreshEndpointStatus(
    { ...analyticsEnv(), DATA: bucket.DATA },
    Date.now(),
    routes,
    analyticsRows([]),
  );
  for (const { path } of keyedOperations()) expect(bucket.p95(path), path).toBeNull();
});

it("reports no keyed latency, and calls no analytics API, without the analytics token", async () => {
  const bucket = snapshotBucket();
  const fetcher = vi.fn(
    analyticsRows([{ method: "GET", route: "/v1/games/:id", requests: 5, durationP95Ms: 10_008 }]),
  );
  await refreshEndpointStatus({ ...statusEnv(), DATA: bucket.DATA }, Date.now(), routes, fetcher);
  expect(fetcher.mock.calls.some(([url]) => isAnalytics(url))).toBe(false);
  expect(bucket.p95("/v1/games/{id}")).toBeNull();
});

it.each([
  [
    "an HTTP error",
    async () => new Response(null, { status: 500 }),
    "Status latency query returned HTTP 500",
  ],
  [
    "a malformed body",
    async () => Response.json({ success: false }),
    "Status latency query failed",
  ],
  [
    "a negative duration",
    async () =>
      Response.json({
        data: [{ method: "GET", route: "/v1/deals", requests: 1, durationP95Ms: -1 }],
      }),
    "Invalid status latency aggregate",
  ],
  ...[null, undefined, "", " ", "NaN", "Infinity", [], true].map(
    (durationP95Ms): [string, () => Promise<Response>, string] => [
      `an unmeasured duration (${JSON.stringify(durationP95Ms)})`,
      async () =>
        Response.json({
          data: [{ method: "GET", route: "/v1/deals", requests: 1, durationP95Ms }],
        }),
      "Invalid status latency aggregate",
    ],
  ),
  [
    "a duplicate route",
    async () =>
      Response.json({
        data: [
          { method: "GET", route: "/v1/deals", requests: 1, durationP95Ms: 5 },
          { method: "GET", route: "/v1/deals", requests: 1, durationP95Ms: 6 },
        ],
      }),
    "Invalid status latency aggregate",
  ],
])(
  "keeps the last snapshot when the metering latency query returns %s",
  async (_name, answer, message) => {
    const put = vi.fn();
    const DATA = {
      head: async () => ({ customMetadata: { end: "1" } }),
      put,
    } as unknown as R2Bucket;
    const refresh = refreshEndpointStatus(
      { ...analyticsEnv(), DATA },
      Date.now(),
      routes,
      async (url, init) => (isAnalytics(url) ? answer() : emptyAggregates(init)),
    );
    await expect(refresh).rejects.toThrow(message);
    expect(put).not.toHaveBeenCalled();
  },
);

const SITE_PAGES = ["/", "/pricing", "/docs", "/docs/coverage", "/steam-winter-sale"];
const STATUS_LINK = '<a href="/status">';
const siteFetch = (path: string, extra: Record<string, unknown>) =>
  worker.fetch(
    new Request(`https://game-data-api.test${path}`),
    { ...env, ...extra },
    createExecutionContext(),
  );

it("links /status from every public page only while the status page answers", async () => {
  await migrate();
  for (const path of SITE_PAGES) {
    const open = await siteFetch(path, { KEY_ENV: "test" });
    expect(open.status).toBe(200);
    expect(await open.text(), `${path} open`).toContain(`${STATUS_LINK}Status</a>`);
    const openLive = await siteFetch(path, { KEY_ENV: "live", PUBLIC_STATUS: "on" });
    expect(await openLive.text(), `${path} live on`).toContain(`${STATUS_LINK}Status</a>`);
    const closed = await siteFetch(path, { KEY_ENV: "live" });
    expect(closed.status).toBe(200);
    expect(await closed.text(), `${path} closed`).not.toContain('href="/status"');
  }
});

it("derives live and awaiting stores from one rule shared by the status table and the coverage page", async () => {
  await migrate();
  const at = Date.parse("2030-01-01T00:00:00.000Z");
  await env.DB.batch([
    env.DB.prepare(
      "INSERT OR REPLACE INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES ('steam', ?1, ?1, ?1, 6, 6, ?1)",
    ).bind(at),
  ]);
  const now = vi.spyOn(Date, "now").mockReturnValue(at);
  try {
    const health = await cachedPriceHealth(env, at);
    const launch = storeLaunchState(health);
    expect(launch.live).toContain("steam");
    expect(launch.awaiting).toContain("gog");
    expect([...launch.live, ...launch.awaiting].sort()).toEqual(Object.keys(ADAPTERS).sort());
    expect(launch.live.filter((store) => launch.awaiting.includes(store))).toEqual([]);

    const table = await (
      await siteFetch("/v1/status", { KEY_ENV: "test" })
    ).json<{ stores: { store: string; active: boolean }[] }>();
    expect(
      table.stores
        .filter(({ active }) => active)
        .map(({ store }) => store)
        .sort(),
    ).toEqual(launch.live);
    expect(
      table.stores
        .filter(({ active }) => !active)
        .map(({ store }) => store)
        .sort(),
    ).toEqual(launch.awaiting);

    const body = await (await siteFetch("/docs/coverage", { KEY_ENV: "test" })).text();
    const section = (id: string) =>
      [
        ...(body.split(`id="${id}"`)[1]?.split("</ul>")[0] ?? "").matchAll(
          /<li><code>([^<]+)<\/code>/g,
        ),
      ].map(([, store]) => store);
    expect(section("live-stores")).toEqual(launch.live);
    expect(section("awaiting-stores")).toEqual(launch.awaiting);
  } finally {
    now.mockRestore();
    await env.DB.prepare("DELETE FROM store_canary WHERE store = 'steam'").run();
  }
});

it("applies the launch rule to a closed gate and to a store without a canary", () => {
  const health = {
    a: { canary: null },
    b: { canary: { gate_opened_at: null } },
    c: { canary: { gate_opened_at: "2030-01-01T00:00:00.000Z" } },
  } as unknown as Parameters<typeof storeLaunchState>[0];
  expect(storeLaunchState(health)).toEqual({ live: ["a", "c"], awaiting: ["b"] });
});

it("keeps /docs/coverage at 200 with a pointer to /status when the health read fails", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2031-01-01T00:00:00.000Z"));
  try {
    const broken = { KEY_ENV: "test", DB: env.UNMIGRATED_DB };
    const page = await siteFetch("/docs/coverage", broken);
    expect(page.status).toBe(200);
    expect(page.headers.get("Cache-Control")).toBe("no-store");
    const body = await page.text();
    expect(body).toContain("The list of live stores is unavailable right now.");
    expect(body).toContain('Check <a href="/status">service status</a> for the current list.');
    expect(body).not.toContain('id="live-stores"');
    const closed = await (await siteFetch("/docs/coverage", { ...broken, KEY_ENV: "live" })).text();
    expect(closed).toContain("The list of live stores is unavailable right now.");
    expect(closed).not.toContain('href="/status"');
  } finally {
    now.mockRestore();
  }
});

it("points /docs and the OpenAPI store parameter at /status only while it answers", async () => {
  const note = "Not every store listed is live yet.";
  const open = await siteFetch("/docs", { KEY_ENV: "test" });
  expect(await open.text()).toContain(
    `${note} See <a href="/docs/coverage#store-launch">which stores are live</a> or <a href="/status">service status</a>`,
  );
  const closed = await (await siteFetch("/docs", { KEY_ENV: "live" })).text();
  expect(closed).toContain(
    `${note} See <a href="/docs/coverage#store-launch">which stores are live</a> for the current list.`,
  );
  const param = (spec: {
    paths: Record<
      string,
      {
        get?: {
          parameters?: { name: string; description?: string; schema: { enum?: string[] } }[];
        };
      }
    >;
  }) =>
    spec.paths["/v1/prices/{store}/{productId}"].get?.parameters?.find(
      ({ name }) => name === "store",
    );
  const openSpec = param(await (await siteFetch("/v1/openapi.json", { KEY_ENV: "test" })).json());
  const closedSpec = param(await (await siteFetch("/v1/openapi.json", { KEY_ENV: "live" })).json());
  expect(openSpec?.description).toBe(`${note} See /status for the current list.`);
  expect(closedSpec?.description).toBe(note);
  expect(openSpec?.schema.enum).toEqual(Object.keys(ADAPTERS));
  expect(closedSpec?.schema.enum).toEqual(openSpec?.schema.enum);
});
