import { describe, expect, it } from "vitest";
import {
  analyticsConfigured,
  meter,
  readUsage,
  routeLatencyQuery,
  usageQuery,
} from "../src/metering";

const accountId = "acct_aaaaaaaaaaaaaaaa";

describe("Analytics Engine readback", () => {
  it("builds a validated SQL query", () => {
    const sql = usageQuery("game_data_api_staging_metering", accountId, "2026-12-01 00:00:00");
    expect(sql).toContain("FROM game_data_api_staging_metering");
    expect(sql).toContain(`index1 = '${accountId}'`);
    expect(sql).toContain("SUM(_sample_interval)");
    expect(() => usageQuery("bad; DROP", accountId, "2026-12-01 00:00:00")).toThrow();
    expect(() => usageQuery("ds", "acct_' OR 1=1 --", "2026-12-01 00:00:00")).toThrow();
    expect(() => usageQuery("ds", accountId, "2026-12-01'")).toThrow();
  });

  it("builds a validated route latency query over successful, measured requests", () => {
    const sql = routeLatencyQuery(
      "game_data_api_production_metering",
      "2026-12-04 20:02:00",
      "2026-12-05 20:02:00",
    );
    expect(sql).toContain("FROM game_data_api_production_metering");
    expect(sql).toContain("quantileExactWeighted(0.95)(double5, _sample_interval)");
    expect(sql).toContain("blob4 = 'ok' AND double5 > 0");
    expect(sql).toContain(
      "timestamp >= toDateTime('2026-12-04 20:02:00') AND timestamp < toDateTime('2026-12-05 20:02:00')",
    );
    expect(() =>
      routeLatencyQuery("bad; DROP", "2026-12-04 20:02:00", "2026-12-05 20:02:00"),
    ).toThrow();
    expect(() => routeLatencyQuery("ds", "2026-12-04'", "2026-12-05 20:02:00")).toThrow();
    expect(() => routeLatencyQuery("ds", "2026-12-04 20:02:00", "x")).toThrow();
  });

  it("records the full request duration in double5 when gateway overhead stays fixed", () => {
    const durations: (number | undefined)[] = [];
    const dataset: AnalyticsEngineDataset = {
      writeDataPoint: (point) => durations.push(point?.doubles?.[4]),
    };

    for (const durationMs of [2.5, 37.25]) {
      meter(dataset, {
        accountId,
        keyId: "aaaaaaaaaaaaaaaa",
        method: "GET",
        route: "/v1/games/:id",
        outcome: "ok",
        requestId: "req-1",
        colo: "LHR",
        status: 200,
        overheadMs: 2.5,
        durationMs,
        billable: true,
      });
    }

    expect(durations).toEqual([2.5, 37.25]);
  });

  it("posts the query with the token and parses rows", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fetcher = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return Response.json({
        data: [
          { route: "/v1/account", outcome: "ok", requests: "12", billable: 12, overheadP95Ms: 0.4 },
        ],
      });
    }) as typeof fetch;
    const rows = await readUsage(
      { accountId: "cfacct", token: "tok", dataset: "game_data_api_local_metering" },
      accountId,
      new Date("2026-12-01T00:00:00Z"),
      fetcher,
    );
    expect(rows).toEqual([
      { route: "/v1/account", outcome: "ok", requests: 12, billable: 12, overheadP95Ms: 0.4 },
    ]);
    expect(seen?.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/cfacct/analytics_engine/sql",
    );
    expect(new Headers(seen?.init.headers).get("Authorization")).toBe("Bearer tok");
    expect(String(seen?.init.body)).toContain("toDateTime('2026-12-01 00:00:00')");
  });

  it("keeps measured zeros and refuses rows with an unmeasured number", async () => {
    const config = { accountId: "a", token: "t", dataset: "x" };
    const read = (row: object) =>
      readUsage(config, accountId, new Date(), (async () =>
        Response.json({
          data: [
            {
              route: "/v1/deals",
              outcome: "ok",
              requests: "2",
              billable: 0,
              overheadP95Ms: 0,
              ...row,
            },
          ],
        })) as typeof fetch);
    expect(await read({})).toEqual([
      { route: "/v1/deals", outcome: "ok", requests: 2, billable: 0, overheadP95Ms: 0 },
    ]);
    for (const field of ["requests", "billable", "overheadP95Ms"]) {
      for (const value of [null, undefined, "", "NaN", "Infinity", -1])
        await expect(read({ [field]: value }), `${field} ${value}`).rejects.toMatchObject({
          code: "analytics_upstream_error",
        });
    }
  });

  it("reports unconfigured analytics and upstream failures as errors", async () => {
    expect(analyticsConfigured({ dataset: "x" })).toBe(false);
    await expect(readUsage({ dataset: "x" }, accountId, new Date())).rejects.toMatchObject({
      code: "analytics_unavailable",
    });
    const failing = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    await expect(
      readUsage({ accountId: "a", token: "t", dataset: "x" }, accountId, new Date(), failing),
    ).rejects.toMatchObject({ code: "analytics_upstream_error" });
    const config = { accountId: "a", token: "t", dataset: "x" };
    for (const body of [
      {},
      { data: null },
      { data: {} },
      { data: [null] },
      { success: false, data: [] },
    ]) {
      await expect(
        readUsage(config, accountId, new Date(), (async () => Response.json(body)) as typeof fetch),
      ).rejects.toMatchObject({ status: 502, code: "analytics_upstream_error" });
    }
    const empty = (async () => Response.json({ data: [] })) as typeof fetch;
    expect(await readUsage(config, accountId, new Date(), empty)).toEqual([]);
  });
});
