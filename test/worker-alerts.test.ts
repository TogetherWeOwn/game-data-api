import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import wrangler from "../wrangler.jsonc?raw";
import profile from "./fixtures/d1-production-5min.json";
import {
  d1Check,
  evaluate,
  evaluationEnd,
  readGateDenials,
  readMetrics,
  runCheck,
} from "../scripts/check-worker-alerts.mjs";

type Alert = { id: string; title: string; detail: string };

const end = Date.parse("2026-12-04T15:15:00Z");
const poll = 5 * 60_000;
const cron = end - 8 * 60_000;
const empty = { active: {}, cron: new Array<number>(), failures: 0, pending: new Array<Alert>() };
const saleIdle = { sale: { backlog: [null, null, null], lagMs: null, deadLetters: [] } };
const healthy = {
  requests: 250,
  errors: 4,
  p95Us: 999_999,
  backlog: [3499, 3499, 3499],
  lagMs: 2_099_999,
  cron: [],
  ...saleIdle,
};
const breached = {
  requests: 250,
  errors: 5,
  p95Us: 1_000_000,
  backlog: [3500, 3600, 3700],
  lagMs: 2_100_000,
  cron: [cron, cron],
  ...saleIdle,
};

const analytics = (row: object) => ({ data: { viewer: { accounts: [row] } } });
const idleSaleRows = { saleBacklog: [], saleLag: [], saleDeadLetters: [] };
const idleD1Rows = {
  d1Window: [
    {
      dimensions: { datetimeFiveMinutes: "2026-12-04T15:10:00Z" },
      sum: { rowsRead: 300, rowsWritten: 20 },
    },
  ],
  d1Days: [{ dimensions: { date: "2026-12-04" }, sum: { rowsRead: 300, rowsWritten: 20 } }],
};
const bucket = (time: number) => ({ datetimeFiveMinutes: new Date(time).toISOString() });

describe("Worker alerts", () => {
  it("opens each crossed threshold and deduplicates a cron failure by invocation minute", () => {
    const first = evaluate(empty, "staging", end, breached);
    expect(first.pending.map(({ title }: { title: string }) => title)).toEqual([
      "Game Data API staging — Worker error rate",
      "Game Data API staging — Worker p95 latency",
      "Game Data API staging — refresh queue backlog",
      "Game Data API staging — refresh queue lag",
      "Game Data API staging — failed cron run",
    ]);
    expect(first.cron).toEqual([cron]);

    const sent = { ...first, pending: [] };
    const next = end + 5 * 60_000;
    expect(evaluate(sent, "staging", next, breached).pending).toEqual([]);
    const recovered = evaluate(sent, "staging", next, healthy);
    expect(evaluate(recovered, "staging", next + 1, breached).pending).toHaveLength(4);
  });

  it("requires a latency sample and preserves open signals when analytics has no data", () => {
    const lowTraffic = { ...healthy, requests: 29, errors: 0, p95Us: 1_500_000 };
    expect(evaluate(empty, "staging", end, lowTraffic).pending).toEqual([]);
    const open = evaluate(empty, "staging", end, breached);
    const missing = {
      requests: 0,
      errors: 0,
      p95Us: null,
      backlog: [null, null, null],
      lagMs: null,
      cron: [],
      ...saleIdle,
    };
    expect(evaluate(open, "staging", end, missing).active).toEqual(open.active);
  });

  it("requires three adjacent high backlog buckets and rearms on a confirmed low bucket", () => {
    for (const backlog of [
      [2290, 3647, 1769],
      [null, 5000, 5000],
      [5000, null, 5000],
    ]) {
      expect(evaluate(empty, "production", end, { ...healthy, backlog }).pending).toEqual([]);
    }
    const state = evaluate(empty, "production", end, { ...healthy, backlog: [9464, 10779, 11581] });
    expect(state.pending).toHaveLength(1);
    const sent = { ...state, pending: [] };
    const incomplete = evaluate(sent, "production", end, {
      ...healthy,
      backlog: [null, 4000, 5000],
    });
    expect(incomplete.active.backlog).toBe(true);
    const recovered = evaluate(incomplete, "production", end, {
      ...healthy,
      backlog: [null, 3499, null],
    });
    expect(recovered.active.backlog).toBe(false);
    expect(
      evaluate(recovered, "production", end, { ...healthy, backlog: [4000, 4000, 4000] }).pending,
    ).toHaveLength(1);
  });

  it("includes the crossed threshold and the matching production analytics view", () => {
    const alertDetails = evaluate(empty, "production", end, breached).pending.map(
      ({ detail }: { detail: string }) => detail,
    );
    const worker = "/workers/services/view/game-data-api-production/production";
    const queue = "/workers/queues/view/57914cb544d740719f094f6f9ae9d660/metrics";
    for (const [index, threshold, page] of [
      [0, "2% with at least 5 failures", worker + "/metrics"],
      [1, "1000 ms with at least 30 invocations", worker + "/metrics"],
      [2, "3500 queued messages in each of 3 consecutive five-minute averages", queue],
      [3, "35 minutes on average", queue],
      [4, "one failed invocation", worker + "/observability"],
    ] as const) {
      expect(alertDetails[index]).toContain(`Threshold ${threshold}.`);
      expect(alertDetails[index]).toMatch(/\nhttps:\/\/dash\.cloudflare\.com\//);
      expect(alertDetails[index].endsWith(page)).toBe(true);
    }
    expect(alertDetails[0]).toContain("2026-12-04T15:00:00.000Z to 2026-12-04T15:15:00.000Z");
    expect(alertDetails[2]).toContain("2026-12-04T15:00:00.000Z to 2026-12-04T15:15:00.000Z");
    expect(alertDetails[4]).toContain("UTC event time 2026-12-04T15:07:00.000Z");
  });

  it("alerts on key-lookup gate denials only at 20 or more and at least 1% of HTTP invocations", () => {
    const withDenials = (gateDenials: number, requests = 250) => ({
      ...healthy,
      requests,
      errors: 0,
      gateDenials,
    });
    const titles = (state: { pending: { title: string }[] }) =>
      state.pending.map(({ title }) => title);
    expect(titles(evaluate(empty, "production", end, withDenials(19)))).toEqual([]);
    expect(titles(evaluate(empty, "production", end, withDenials(20, 2001)))).toEqual([]);
    const opened = evaluate(empty, "production", end, withDenials(20, 2000));
    expect(titles(opened)).toEqual(["Game Data API production — key-lookup gate denials"]);
    expect(opened.pending[0].detail).toContain("Threshold 20 denials and 1% of HTTP invocations.");
    expect(opened.pending[0].detail).toContain("20 requests with unrecognised API keys");
    expect(opened.pending[0].detail).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
    const sent = { ...opened, pending: [] };
    expect(evaluate(sent, "production", end + poll, withDenials(50, 2000)).pending).toEqual([]);
    const rearmed = evaluate(sent, "production", end + poll, withDenials(0, 2000));
    expect(
      titles(evaluate(rearmed, "production", end + 2 * poll, withDenials(30, 2000))),
    ).toHaveLength(1);
    let failing = evaluate(empty, "production", end, { ...healthy, gateError: true });
    failing = evaluate(failing, "production", end, { ...healthy, gateError: true });
    expect(failing.pending).toEqual([]);
    failing = evaluate(failing, "production", end, { ...healthy, gateError: true });
    expect(titles(failing)).toEqual(["Game Data API production — gate denial monitor failing"]);
    expect(evaluate({ ...failing, pending: [] }, "production", end, healthy).gateFailures).toBe(0);
    expect(evaluate(sent, "production", end + poll, healthy).active["auth-gate"]).toBe(true);
    expect(titles(evaluate(empty, "production", end, healthy))).toEqual([]);
  });

  it("sums logged denials for the window in one Workers Logs request", async () => {
    const calc = (value: number) => ({
      success: true,
      errors: [],
      result: { calculations: [{ calculation: "sum", aggregates: [{ value }] }] },
    });
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json(calc(37)))
      .mockResolvedValueOnce(new Response("{}", { status: 403 }))
      .mockResolvedValueOnce(
        Response.json({ success: true, errors: [], result: { calculations: [] } }),
      );
    await expect(readGateDenials("production", end, "token", request)).resolves.toBe(37);
    const [url, init] = request.mock.calls[0];
    expect(url).toContain("/workers/observability/telemetry/query");
    expect(init.headers.authorization).toBe("Bearer token");
    expect(JSON.parse(init.body)).toMatchObject({
      view: "calculations",
      timeframe: { from: end - 15 * 60_000, to: end },
      parameters: {
        filters: [
          { key: "$metadata.service", value: "game-data-api-production" },
          { key: "event", value: "auth_gate_denied" },
        ],
        calculations: [{ operator: "sum", key: "denials" }],
      },
    });
    await expect(readGateDenials("production", end, "token", request)).rejects.toThrow("HTTP 403");
    await expect(readGateDenials("production", end, "token", request)).rejects.toThrow(
      "Invalid Workers Logs result",
    );
    await expect(readGateDenials("production", end, undefined, request)).rejects.toThrow(
      "configuration",
    );
  });

  it("alerts once after three failed reads and rearms when metrics return", () => {
    const check = (state: typeof empty) => evaluate(state, "production", end, undefined);
    const alert = check(check(check(empty)));
    expect(alert.pending).toHaveLength(1);
    expect(alert.pending[0].title).toMatch(/analytics monitor failing/);
    const sent = { ...alert, pending: [] };
    expect(check(sent).pending).toEqual([]);
    const recovered = evaluate(sent, "production", end, healthy);
    expect(check(check(check(recovered))).pending).toHaveLength(1);
  });

  it("persists an alert and retries with the same delivery ID after the metric recovers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "worker-alert-test-"));
    const path = join(dir, "state");
    try {
      const notify = vi.fn().mockRejectedValueOnce(new Error("delivery timed out"));
      const sample = { ...healthy, backlog: [4700, 4600, 4500] };
      await expect(runCheck("staging", path, end, async () => sample, notify)).rejects.toThrow(
        "delivery timed out",
      );
      const persisted = JSON.parse(await readFile(path, "utf8"));
      expect(persisted.pending).toHaveLength(1);

      await runCheck("staging", path, end + 5 * 60_000, async () => healthy, notify);
      expect(notify.mock.calls[0]).toEqual(notify.mock.calls[1]);
      expect(JSON.parse(await readFile(path, "utf8")).pending).toEqual([]);
      await runCheck("staging", path, end + 10 * 60_000, async () => healthy, notify);
      expect(notify).toHaveBeenCalledTimes(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("queries delayed, bounded windows in one request and preserves Worker alerts on sale analytics failures", async () => {
    const result = {
      fetch: [{ sum: { requests: 250 }, quantiles: { requestDurationP95: 1_000_000 } }],
      errors: [{ sum: { requests: 5 } }],
      backlog: [
        { dimensions: { datetimeFiveMinutes: "2026-12-04T15:10:00Z" }, avg: { messages: 3700 } },
        { dimensions: { datetimeFiveMinutes: "2026-12-04T15:00:00Z" }, avg: { messages: 3500 } },
        { dimensions: { datetimeFiveMinutes: "2026-12-04T15:05:00Z" }, avg: { messages: 3600 } },
      ],
      lag: [{ avg: { lagTime: 2_100_000 } }],
      cron: [{ dimensions: { datetimeMinute: new Date(cron).toISOString() } }],
      ...idleSaleRows,
      ...idleD1Rows,
    };
    const body = analytics(result);
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json(body))
      .mockResolvedValueOnce(Response.json({ ...body, errors: [{ message: "partial result" }] }))
      .mockResolvedValueOnce(
        Response.json({
          ...body,
          errors: [
            { message: "dead-letter dataset", path: ["viewer", "accounts", 0, "saleDeadLetters"] },
          ],
        }),
      )
      .mockResolvedValueOnce(Response.json(analytics({ ...result, saleDeadLetters: null })));
    const windowEnd = evaluationEnd(Date.parse("2026-12-04T15:24:59Z"));
    expect(windowEnd).toBe(end);
    const d1 = {
      five: [...Array(11).fill(null), { read: 300, written: 20 }],
      days: [{ day: "2026-12-04", read: 300, written: 20 }],
    };
    expect(await readMetrics("production", windowEnd, "test-token", request)).toEqual({
      ...breached,
      cron: [cron],
      d1,
    });
    expect(request).toHaveBeenCalledTimes(1);
    const { query, variables } = JSON.parse(request.mock.calls[0][1].body);
    expect(query).toContain("d1Window: d1AnalyticsAdaptiveGroups");
    expect(query).toContain('queueId: $saleDelivery, actionType: "ReadMessage"');
    expect(query).toContain('queueId: $saleDeadLetter, actionType: "WriteMessage"');
    expect(variables).toMatchObject({
      script: "game-data-api-production",
      queue: "57914cb544d740719f094f6f9ae9d660",
      saleDelivery: "8e86063a0b99487b8035f7b53d4e3d98",
      saleDeadLetter: "1d9817f7210d438cbe5166c0d2550b9c",
      start: "2026-12-04T15:00:00.000Z",
      end: "2026-12-04T15:15:00.000Z",
      incidentStart: "2026-12-04T12:15:00.000Z",
      d1: "a1dd15f5-a442-4fb8-8f1e-96eac721ce29",
      d1Start: "2026-12-04T14:15:00.000Z",
      d1DaysStart: "2026-11-27T00:00:00.000Z",
    });
    await expect(readMetrics("staging", end, "test-token", request)).rejects.toThrow("rejected");
    expect(JSON.parse(request.mock.calls[1][1].body).variables).toMatchObject({
      saleDelivery: "8bc452e87f614a6184aa090769ebcbae",
      saleDeadLetter: "acbf6d65f63c49aca594fe5f85f4f9b4",
    });
    const partial = { ...breached, cron: [cron], sale: null, d1 };
    expect(await readMetrics("production", end, "test-token", request)).toEqual(partial);
    expect(await readMetrics("production", end, "test-token", request)).toEqual(partial);
    const active = { ...empty, active: { "sale-stall": true }, failures: 2 };
    const incidents = evaluate(active, "production", end, partial);
    expect(incidents.active).toMatchObject({
      "sale-stall": true,
      monitor: true,
      errors: true,
      backlog: true,
    });
  });

  it("replays normal retries, stalled delivery and consumed dead letters through the monitor", async () => {
    const defaults = {
      fetch: [],
      errors: [],
      backlog: [],
      lag: [],
      cron: [],
      ...idleSaleRows,
      ...idleD1Rows,
    };
    async function replay(when: number, sale: object, state: typeof empty) {
      const request = vi.fn().mockResolvedValue(Response.json(analytics({ ...defaults, ...sale })));
      return evaluate(
        state,
        "production",
        when,
        await readMetrics("production", when, "test-token", request),
      );
    }
    const windowBacklog = (when: number) =>
      [3, 2, 1].map((offset) => ({
        dimensions: bucket(when - offset * poll),
        avg: { messages: 2 },
      }));
    const normal = { saleBacklog: windowBacklog(end), saleLag: [{ avg: { lagTime: 190_000 } }] };
    expect((await replay(end, normal, empty)).pending).toEqual([]);

    const stalled = await replay(end, { saleBacklog: windowBacklog(end) }, empty);
    expect(stalled.pending).toEqual([
      expect.objectContaining({
        title: expect.stringContaining("queue stalled"),
        detail: expect.stringContaining("/queues/view/8e86063a0b99487b8035f7b53d4e3d98/metrics"),
      }),
    ]);
    const sparse = await replay(
      end + poll,
      { saleBacklog: windowBacklog(end + poll).slice(1) },
      { ...stalled, pending: [] },
    );
    expect(sparse.active["sale-stall"]).toBe(true);
    expect(sparse.pending).toEqual([]);

    const terminal = { dimensions: bucket(end), sum: { billableOperations: 2 } };
    const deadLetters = await replay(
      end + poll,
      { saleLag: normal.saleLag, saleDeadLetters: [terminal] },
      sparse,
    );
    expect(deadLetters.active["sale-stall"]).toBe(false);
    expect(deadLetters.pending).toEqual([
      expect.objectContaining({
        title: expect.stringContaining("retries exhausted"),
        detail: expect.stringMatching(
          /2 writes to the dead-letter queue.*\n.*\/queues\/view\/1d9817f7210d438cbe5166c0d2550b9c\/metrics/,
        ),
      }),
    ]);
    const noData = await replay(end + 2 * poll, {}, { ...deadLetters, pending: [] });
    const sameBurst = { ...terminal, dimensions: bucket(end + 2 * poll) };
    const repeated = await replay(
      end + 3 * poll,
      { saleDeadLetters: [sameBurst, terminal] },
      noData,
    );
    expect(repeated.pending).toEqual([]);

    const newBurst = { ...terminal, dimensions: bucket(end + 6 * poll) };
    const nextIncident = await replay(
      end + 7 * poll,
      {
        saleLag: [{ avg: { lagTime: 600_000 } }],
        saleDeadLetters: [newBurst, sameBurst, terminal],
      },
      repeated,
    );
    expect(nextIncident.pending.map(({ title }: { title: string }) => title)).toEqual([
      "Game Data API production — price-drop webhook queue stalled",
      "Game Data API production — price-drop webhook queue retries exhausted",
    ]);
  });

  it("keeps the D1 database ids and the staging exclusion in step with wrangler.jsonc", async () => {
    expect(
      wrangler.match(
        /"database_name": "game-data-api-production",\s*"database_id": "([^"]+)"/,
      )?.[1],
    ).toBe("a1dd15f5-a442-4fb8-8f1e-96eac721ce29");
    const request = vi.fn().mockResolvedValue(
      Response.json(
        analytics({
          fetch: [],
          errors: [],
          backlog: [],
          lag: [],
          cron: [],
          ...idleSaleRows,
        }),
      ),
    );
    const staging = await readMetrics("staging", end, "test-token", request);
    expect(staging).not.toHaveProperty("d1");
    const { query, variables } = JSON.parse(request.mock.calls[0][1].body);
    expect(query).not.toContain("d1Analytics");
    expect(variables).not.toHaveProperty("d1");
  });
});

type Bucket = [string, number, number];
const series = new Map(
  (profile as Bucket[]).map(([time, read, written]) => [Date.parse(time), { read, written }]),
);
const day = 86_400_000;
const at = (iso: string) => Date.parse(iso);
const iso = (time: number) => new Date(time).toISOString();

function d1Rows(rows: Map<number, { read: number; written: number }>, when: number) {
  const days = new Map<string, { read: number; written: number }>();
  const windowStart = when - 12 * poll;
  const d1Window: object[] = [];
  const dayStart = Math.floor((when - 1) / day) * day;
  for (const [time, { read, written }] of rows) {
    if (time >= when || time < dayStart - 7 * day) continue;
    if (time >= windowStart) {
      d1Window.push({
        dimensions: { datetimeFiveMinutes: iso(time) },
        sum: { rowsRead: read, rowsWritten: written },
      });
    }
    const key = iso(time).slice(0, 10);
    const total = days.get(key) ?? { read: 0, written: 0 };
    days.set(key, { read: total.read + read, written: total.written + written });
  }
  const d1Days = [...days].map(([date, { read, written }]) => ({
    dimensions: { date },
    sum: { rowsRead: read, rowsWritten: written },
  }));
  return { d1Window, d1Days };
}

async function replay(
  rows: Map<number, { read: number; written: number }>,
  from: number,
  to: number,
  start = empty,
) {
  const base = { fetch: [], errors: [], backlog: [], lag: [], cron: [], ...idleSaleRows };
  const alerts: (Alert & { end: number })[] = [];
  let state: typeof empty & { d1Alerts?: object } = start;
  for (let when = from; when <= to; when += poll) {
    const request = vi
      .fn()
      .mockResolvedValue(Response.json(analytics({ ...base, ...d1Rows(rows, when) })));
    state = evaluate(
      state,
      "production",
      when,
      await readMetrics("production", when, "test-token", request),
    );
    alerts.push(...state.pending.map((alert) => ({ ...alert, end: when })));
    state = { ...state, pending: [] };
  }
  return { alerts, state };
}

describe("D1 rows alert", () => {
  const written = <T extends Alert>(alerts: T[]) =>
    alerts.filter(({ title }) => title.includes("rows written"));

  it("pages within 15 minutes of the Dec 4 21:25 UTC burst, once, naming the day and window", async () => {
    const { alerts } = await replay(series, at("2026-12-04T00:05:00Z"), at("2026-12-05T00:00:00Z"));
    const burst = alerts.filter(({ end }) => end >= at("2026-12-04T21:00:00Z"));
    expect(burst).toHaveLength(1);
    const [alert] = burst;
    expect(alert.title).toBe("Game Data API production — D1 rows written above the 7-day baseline");
    expect(alert.end + poll - at("2026-12-04T21:25:00Z")).toBeLessThanOrEqual(15 * 60_000);
    expect(alert.detail).toContain(
      "in the 15 minutes before 2026-12-04T21:30:00.000Z (limit 500,000)",
    );
    expect(alert.detail).toContain(
      "The busiest five minutes of the last hour started 2026-12-04T21:25:00.000Z with 2,239,540.",
    );
    expect(alert.detail).toContain(
      "UTC window 2026-12-04T21:15:00.000Z to 2026-12-04T21:30:00.000Z.",
    );
    expect(alert.detail).toMatch(
      /\nhttps:\/\/dash\.cloudflare\.com\/.*\/workers\/d1\/databases\/a1dd15f5-.*\/metrics$/,
    );
    expect(alert.id).toBe(`gda-worker-alerts-production-d1-written-${at("2026-12-04T21:30:00Z")}`);
  });

  it("stays quiet through Dec 5 after the release, with the baseline read from the same analytics", async () => {
    const { alerts, state } = await replay(
      series,
      at("2026-12-05T01:00:00Z"),
      at("2026-12-06T00:00:00Z"),
    );
    expect(alerts).toEqual([]);
    expect(state.failures).toBe(0);
  });

  it("stays quiet on the 22,854 rows per two hours of the Dec 5 steady state and on a 544,000-row day", () => {
    const quiet = {
      five: Array(12).fill({ read: 4_000, written: 1_900 }),
      days: [{ day: "2026-12-05", read: 544_000, written: 544_000 }],
    };
    expect(
      evaluate(empty, "production", at("2026-12-05T12:00:00Z"), { ...healthy, d1: quiet }).pending,
    ).toEqual([]);
  });

  const steady = (day: string, written: number, read = written * 10) => ({ day, read, written });
  const baselineDays = ["2026-12-01", "2026-12-02", "2026-12-03"].map((d) => steady(d, 1_000_000));
  const noise = (written: number, read = 0) =>
    Array(12).fill({ read: read / 12, written: written / 12 });

  it("scales the limit to 12x the 7-day median for a window and 3x for the day, above the floors", () => {
    const days = [...baselineDays, steady("2026-12-04", 8_000_000)];
    const d1 = { five: noise(0), days };
    const check = d1Check("written", d1, at("2026-12-04T12:00:00Z"));
    expect(check.baseline).toBe(1_000_000);
    expect(check.baselineDays).toBe(3);
    expect(check.checks.map(({ limit }: { limit: number }) => limit)).toEqual([
      500_000, 1_000_000, 5_000_000,
    ]);
    const big = [...Array(3)].map((_, i) => steady(`2026-12-0${i + 1}`, 160_000_000));
    const scaled = d1Check(
      "written",
      { five: noise(0), days: [...big, steady("2026-12-04", 1)] },
      at("2026-12-04T12:00:00Z"),
    );
    expect(scaled.checks.map(({ limit }: { limit: number }) => limit)).toEqual([
      20_000_000, 80_000_000, 480_000_000,
    ]);
  });

  it("alerts on the day total alone, on the 60-minute window alone, and on rows read", () => {
    const run = (d1: object) =>
      evaluate(empty, "production", at("2026-12-04T12:00:00Z"), { ...healthy, d1 }).pending;
    const dayOnly = run({
      five: noise(10),
      days: [...baselineDays, steady("2026-12-04", 5_000_000)],
    });
    expect(dayOnly).toHaveLength(1);
    expect(dayOnly[0].detail).toMatch(
      /^5,000,000 in the UTC day 2026-12-04 so far \(limit 5,000,000\)\./,
    );
    expect(dayOnly[0].detail).toContain("The 7-day median is 1,000,000 a day over 3 days.");
    const hourOnly = run({
      five: [{ read: 0, written: 1_000_000 }, ...Array(11).fill(null)],
      days: [...baselineDays, steady("2026-12-04", 1_000_000)],
    });
    expect(hourOnly).toHaveLength(1);
    expect(hourOnly[0].detail).toMatch(
      /^1,000,000 in the 60 minutes before 2026-12-04T12:00:00.000Z \(limit 1,000,000\)\. /,
    );
    const read = run({
      five: noise(10, 30_000_000),
      days: [...baselineDays, steady("2026-12-04", 10, 30_000_000)],
    });
    expect(read.map(({ title }: { title: string }) => title)).toEqual([
      "Game Data API production — D1 rows read above the 7-day baseline",
    ]);
    expect(read[0].id).toBe(`gda-worker-alerts-production-d1-read-${at("2026-12-04T12:00:00Z")}`);
  });

  it("pages once for a burst that spans several buckets and a UTC midnight, and again only for a new burst", () => {
    const poll1 = at("2026-12-04T23:40:00Z");
    const rows = new Map<number, { read: number; written: number }>();
    for (let t = poll1 - 2 * day; t < poll1 + 4 * 60 * 60_000; t += poll)
      rows.set(t, { read: 0, written: 2_000 });
    for (let i = 0; i < 3; i += 1) rows.set(poll1 + i * poll, { read: 0, written: 800_000 });
    for (let i = 0; i < 3; i += 1)
      rows.set(poll1 + 3 * 60 * 60_000 + i * poll, { read: 0, written: 800_000 });
    const prior = ["2026-12-01", "2026-12-02", "2026-12-03"].map((d) => steady(d, 1_000_000));
    const metricsAt = (when: number) => {
      const five = Array.from({ length: 12 }, (_, i) => {
        const bucket = rows.get(when - (12 - i) * poll);
        return bucket ?? null;
      });
      const days = new Map(prior.map((entry) => [entry.day, entry]));
      for (const [time, { written }] of rows) {
        if (time >= when) continue;
        const key = iso(time).slice(0, 10);
        const entry = days.get(key) ?? { day: key, read: 0, written: 0 };
        days.set(key, { ...entry, written: entry.written + written });
      }
      return {
        ...healthy,
        d1: { five, days: [...days.values()].filter(({ day }) => day >= "2026-12-01") },
      };
    };
    let state = empty;
    const pages: string[] = [];
    for (let when = poll1 + poll; when <= poll1 + 4 * 60 * 60_000 + 30 * 60_000; when += poll) {
      state = evaluate(state, "production", when, metricsAt(when));
      pages.push(...state.pending.map(() => iso(when)));
      state = { ...state, pending: [] };
    }
    expect(pages).toEqual(["2026-12-04T23:45:00.000Z", "2026-12-05T02:45:00.000Z"]);
  });

  describe("inside the hour after a page", () => {
    const first = at("2026-12-04T10:05:00Z");
    const d1At = (written: number, dayWritten = written, before = 0) => ({
      ...healthy,
      d1: {
        five: [
          ...Array(10).fill({ read: 0, written: 2_000 }),
          { read: 0, written: before },
          { read: 0, written },
        ],
        days: [...baselineDays, steady("2026-12-04", dayWritten)],
      },
    });
    const paged = evaluate(empty, "production", first, d1At(900_000));
    const sent = { ...paged, pending: [] };
    const quiet = (state: typeof sent, when: number, written: number, before = 0) =>
      evaluate(state, "production", when, d1At(written, undefined, before));

    it("folds the same burst growing into the 60-minute total and a still-open burst getting larger", () => {
      expect(paged.pending).toHaveLength(1);
      expect(paged.d1Alerts.written).toEqual({ open: ["15 minutes"], paged: first });
      const grown = quiet(sent, first + poll, 900_000, 900_000);
      expect(grown.pending).toEqual([]);
      expect(grown.d1Alerts.written.open).toContain("60 minutes");
      const bigger = quiet({ ...grown, pending: [] }, first + 2 * poll, 6_000_000, 900_000);
      expect(bigger.pending).toEqual([]);
    });

    it("pages a runaway that opens a closed check at 4x its limit inside the hour, not a small one", () => {
      const closed = quiet(sent, first + 10 * poll, 0);
      expect(closed.d1Alerts.written.open).toEqual([]);
      expect(quiet({ ...closed, pending: [] }, first + 11 * poll, 900_000).pending).toEqual([]);
      expect(quiet({ ...closed, pending: [] }, first + 11 * poll, 3_000_000).pending).toHaveLength(
        1,
      );
    });

    it("pages a small second burst once the hour has passed, since it was not folded into the open checks", () => {
      const closed = quiet(sent, first + 10 * poll, 0);
      const later = quiet({ ...closed, pending: [] }, first + 13 * poll + poll, 900_000);
      expect(later.pending).toHaveLength(1);
    });
  });

  it("does not page the day total crossing its limit on a day the metric already paged, and ignores a future paged time", () => {
    const base = at("2026-12-04T10:05:00Z");
    const open = { ...empty, d1Alerts: { written: { open: ["15 minutes"], paged: base } } };
    const crossing = {
      ...healthy,
      d1: {
        five: Array(12).fill({ read: 0, written: 1_000 }),
        days: [...baselineDays, steady("2026-12-04", 5_000_000)],
      },
    };
    expect(evaluate(open, "production", base + 6 * 60 * 60_000, crossing).pending).toEqual([]);
    const fresh = evaluate(
      { ...empty, d1Alerts: { written: { open: [], paged: at("2026-12-03T22:00:00Z") } } },
      "production",
      base + 6 * 60 * 60_000,
      crossing,
    );
    expect(fresh.pending).toHaveLength(1);
    const future = {
      ...empty,
      d1Alerts: { written: { open: [], paged: base + 24 * 60 * 60_000 } },
    };
    const burst = {
      ...healthy,
      d1: {
        five: [...Array(11).fill(null), { read: 0, written: 900_000 }],
        days: [...baselineDays, steady("2026-12-04", 900_000)],
      },
    };
    expect(evaluate(future, "production", base, burst).pending).toHaveLength(1);
  });

  it("keeps the D1 state and counts a failed poll when D1 analytics are empty, errored or malformed", async () => {
    const base = { fetch: [], errors: [], backlog: [], lag: [], cron: [], ...idleSaleRows };
    const read = async (extra: object, errors?: object[]) =>
      readMetrics(
        "production",
        end,
        "t",
        vi
          .fn()
          .mockResolvedValue(
            Response.json({ ...analytics({ ...base, ...extra }), ...(errors && { errors }) }),
          ),
      );
    for (const extra of [
      { d1Window: [], d1Days: [] },
      {
        ...idleD1Rows,
        d1Window: [
          {
            dimensions: { datetimeFiveMinutes: "2026-12-04T15:07:00Z" },
            sum: { rowsRead: 1, rowsWritten: 1 },
          },
        ],
      },
    ]) {
      expect(await read(extra)).toHaveProperty("d1", null);
    }
    const errored = await read(idleD1Rows, [
      { message: "boom", path: ["viewer", "accounts", 0, "d1Window"] },
    ]);
    expect(errored).toHaveProperty("d1", null);
    const open = evaluate(empty, "production", end, {
      ...healthy,
      d1: { five: noise(1_200_000), days: [steady("2026-12-04", 1_200_000)] },
    });
    const failed = evaluate({ ...open, pending: [] }, "production", end + poll, {
      ...healthy,
      d1: null,
    });
    expect(failed.failures).toBe(1);
    expect(failed.d1Alerts).toEqual(open.d1Alerts);
    expect(open.d1Alerts.written).toEqual({ open: ["60 minutes"], paged: end });
    expect(failed.pending).toEqual([]);
    let state = failed;
    for (let i = 0; i < 2; i += 1)
      state = evaluate(state, "production", end + poll, { ...healthy, d1: null });
    expect(state.pending.map(({ title }: { title: string }) => title)).toEqual([
      "Game Data API production — analytics monitor failing",
    ]);
  });

  it("prints a dry run without sending or saving, and rejects invalid D1 state", async () => {
    const dir = await mkdtemp(join(tmpdir(), "worker-alert-test-"));
    const path = join(dir, "state");
    try {
      const notify = vi.fn();
      const d1 = { five: noise(2_500_000), days: [steady("2026-12-04", 2_500_000)] };
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      await expect(
        runCheck("production", path, end, async () => ({ ...healthy, d1 }), notify, true),
      ).resolves.toBe(true);
      const printed = JSON.parse(log.mock.calls[0][0]);
      log.mockRestore();
      expect(printed.alerts).toHaveLength(1);
      expect(printed.alerts[0].title).toContain("D1 rows written");
      expect(notify).not.toHaveBeenCalled();
      await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      await expect(
        runCheck("production", path, end, async () => ({ ...healthy, d1: null }), notify, true),
      ).rejects.toMatchObject({
        name: "Error",
        message: "Incomplete Cloudflare sale queue or D1 analytics",
      });
      expect(notify).not.toHaveBeenCalled();
      await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      const { writeFile } = await import("node:fs/promises");
      for (const d1Alerts of [
        { written: { open: ["yesterday"] } },
        { other: { open: ["day"] } },
        { written: { day: "2026-12-04", ratio: 2 } },
        { read: { open: "day" } },
        { read: { open: [], paged: 1 } },
      ]) {
        await writeFile(
          path,
          JSON.stringify({
            environment: "production",
            active: {},
            cron: [],
            failures: 0,
            pending: [],
            d1Alerts,
          }),
        );
        await expect(
          runCheck("production", path, end, async () => ({ ...healthy, d1 }), notify),
        ).rejects.toThrow("Invalid Worker alert state");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("pages the overloaded Dec 4 four times, never for rows read, and the 21:30 burst last", async () => {
    const { alerts } = await replay(series, at("2026-12-04T00:05:00Z"), at("2026-12-05T00:00:00Z"));
    expect(written(alerts).map(({ end }) => iso(end))).toEqual([
      "2026-12-04T03:55:00.000Z",
      "2026-12-04T11:40:00.000Z",
      "2026-12-04T15:00:00.000Z",
      "2026-12-04T21:30:00.000Z",
    ]);
    expect(alerts[0].detail).toContain(
      "1,024,240 in the 60 minutes before 2026-12-04T03:55:00.000Z (limit 1,000,000)",
    );
    expect(alerts.some(({ title }) => title.includes("rows read"))).toBe(false);
  });
});
