import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
// @ts-expect-error plain ESM ops monitor
import { evaluate, evaluationEnd, readGateDenials, readMetrics, runCheck } from "../scripts/check-worker-alerts.mjs";

const end = Date.parse("2026-12-04T15:15:00Z");
const poll = 5 * 60_000;
const cron = end - 8 * 60_000;
const empty = { active: {}, cron: [], failures: 0, pending: [] };
const saleIdle = { sale: { backlog: [null, null, null], lagMs: null, deadLetters: [] } };
const healthy = {
  requests: 250, errors: 4, p95Us: 999_999, backlog: [3499, 3499, 3499], lagMs: 2_099_999, cron: [], ...saleIdle,
};
const breached = {
  requests: 250, errors: 5, p95Us: 1_000_000, backlog: [3500, 3600, 3700], lagMs: 2_100_000, cron: [cron, cron], ...saleIdle,
};

const analytics = (row: object) => ({ data: { viewer: { accounts: [row] } } });
const idleSaleRows = { saleBacklog: [], saleLag: [], saleDeadLetters: [] };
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
    const missing = { requests: 0, errors: 0, p95Us: null, backlog: [null, null, null], lagMs: null, cron: [], ...saleIdle };
    expect(evaluate(open, "staging", end, missing).active).toEqual(open.active);
  });

  it("requires three adjacent high backlog buckets and rearms on a confirmed low bucket", () => {
    for (const backlog of [[2290, 3647, 1769], [null, 5000, 5000], [5000, null, 5000]]) {
      expect(evaluate(empty, "production", end, { ...healthy, backlog }).pending).toEqual([]);
    }
    const state = evaluate(empty, "production", end, { ...healthy, backlog: [9464, 10779, 11581] });
    expect(state.pending).toHaveLength(1);
    const sent = { ...state, pending: [] };
    const incomplete = evaluate(sent, "production", end, { ...healthy, backlog: [null, 4000, 5000] });
    expect(incomplete.active.backlog).toBe(true);
    const recovered = evaluate(incomplete, "production", end, { ...healthy, backlog: [null, 3499, null] });
    expect(recovered.active.backlog).toBe(false);
    expect(evaluate(recovered, "production", end, { ...healthy, backlog: [4000, 4000, 4000] }).pending).toHaveLength(1);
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
    const withDenials = (gateDenials: number, requests = 250) => ({ ...healthy, requests, errors: 0, gateDenials });
    const titles = (state: { pending: { title: string }[] }) => state.pending.map(({ title }) => title);
    expect(titles(evaluate(empty, "production", end, withDenials(19)))).toEqual([]);
    expect(titles(evaluate(empty, "production", end, withDenials(20, 2001)))).toEqual([]);
    const opened = evaluate(empty, "production", end, withDenials(20, 2000));
    expect(titles(opened)).toEqual(["Game Data API production — key-lookup gate denials"]);
    expect(opened.pending[0].detail).toContain("Threshold 20 denials and 1% of HTTP invocations.");
    expect(opened.pending[0].detail).toContain("20 requests with unrecognised API keys");
    expect(opened.pending[0].detail).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
    // One alert per incident: a still-breached poll is quiet, a quiet poll rearms.
    const sent = { ...opened, pending: [] };
    expect(evaluate(sent, "production", end + poll, withDenials(50, 2000)).pending).toEqual([]);
    const rearmed = evaluate(sent, "production", end + poll, withDenials(0, 2000));
    expect(titles(evaluate(rearmed, "production", end + 2 * poll, withDenials(30, 2000)))).toHaveLength(1);
    // Three failed reads with the token set raise one monitor alert; a good read clears it.
    let failing = evaluate(empty, "production", end, { ...healthy, gateError: true });
    failing = evaluate(failing, "production", end, { ...healthy, gateError: true });
    expect(failing.pending).toEqual([]);
    failing = evaluate(failing, "production", end, { ...healthy, gateError: true });
    expect(titles(failing)).toEqual(["Game Data API production — gate denial monitor failing"]);
    expect(evaluate({ ...failing, pending: [] }, "production", end, healthy).gateFailures).toBe(0);
    // No reading (no token, failed read) neither alerts nor rearms.
    expect(evaluate(sent, "production", end + poll, healthy).active["auth-gate"]).toBe(true);
    expect(titles(evaluate(empty, "production", end, healthy))).toEqual([]);
  });

  it("sums logged denials for the window in one Workers Logs request", async () => {
    const calc = (value: number) => ({ success: true, errors: [], result: { calculations: [{ calculation: "sum", aggregates: [{ value }] }] } });
    const request = vi.fn()
      .mockResolvedValueOnce(Response.json(calc(37)))
      .mockResolvedValueOnce(new Response("{}", { status: 403 }))
      .mockResolvedValueOnce(Response.json({ success: true, errors: [], result: { calculations: [] } }));
    await expect(readGateDenials("production", end, "token", request)).resolves.toBe(37);
    const [url, init] = request.mock.calls[0];
    expect(url).toContain("/workers/observability/telemetry/query");
    expect(init.headers.authorization).toBe("Bearer token");
    expect(JSON.parse(init.body)).toMatchObject({
      view: "calculations", timeframe: { from: end - 15 * 60_000, to: end },
      parameters: {
        filters: [
          { key: "$metadata.service", value: "game-data-api-production" },
          { key: "event", value: "auth_gate_denied" },
        ],
        calculations: [{ operator: "sum", key: "denials" }],
      },
    });
    await expect(readGateDenials("production", end, "token", request)).rejects.toThrow("HTTP 403");
    await expect(readGateDenials("production", end, "token", request)).rejects.toThrow("Invalid Workers Logs result");
    await expect(readGateDenials("production", end, undefined, request)).rejects.toThrow("configuration");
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
      await expect(runCheck("staging", path, end, async () => sample, notify)).rejects.toThrow("delivery timed out");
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
    };
    const body = analytics(result);
    const request = vi.fn()
      .mockResolvedValueOnce(Response.json(body))
      .mockResolvedValueOnce(Response.json({ ...body, errors: [{ message: "partial result" }] }))
      .mockResolvedValueOnce(Response.json({
        ...body, errors: [{ message: "dead-letter dataset", path: ["viewer", "accounts", 0, "saleDeadLetters"] }],
      }))
      .mockResolvedValueOnce(Response.json(analytics({ ...result, saleDeadLetters: null })));
    const windowEnd = evaluationEnd(Date.parse("2026-12-04T15:24:59Z"));
    expect(windowEnd).toBe(end);
    expect(await readMetrics("production", windowEnd, "test-token", request)).toEqual({ ...breached, cron: [cron] });
    expect(request).toHaveBeenCalledTimes(1);
    const { query, variables } = JSON.parse(request.mock.calls[0][1].body);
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
    });
    await expect(readMetrics("staging", end, "test-token", request)).rejects.toThrow("rejected");
    expect(JSON.parse(request.mock.calls[1][1].body).variables).toMatchObject({
      saleDelivery: "8bc452e87f614a6184aa090769ebcbae",
      saleDeadLetter: "acbf6d65f63c49aca594fe5f85f4f9b4",
    });
    const partial = { ...breached, cron: [cron], sale: null };
    expect(await readMetrics("production", end, "test-token", request)).toEqual(partial);
    expect(await readMetrics("production", end, "test-token", request)).toEqual(partial);
    const active = { ...empty, active: { "sale-stall": true }, failures: 2 };
    const incidents = evaluate(active, "production", end, partial);
    expect(incidents.active).toMatchObject({ "sale-stall": true, monitor: true, errors: true, backlog: true });
  });

  it("replays normal retries, stalled delivery and consumed dead letters through the monitor", async () => {
    const defaults = { fetch: [], errors: [], backlog: [], lag: [], cron: [], ...idleSaleRows };
    async function replay(when: number, sale: object, state: typeof empty) {
      const request = vi.fn().mockResolvedValue(Response.json(analytics({ ...defaults, ...sale })));
      return evaluate(state, "production", when, await readMetrics("production", when, "test-token", request));
    }
    const windowBacklog = (when: number) => [3, 2, 1].map((offset) => ({
      dimensions: bucket(when - offset * poll), avg: { messages: 2 },
    }));
    const normal = { saleBacklog: windowBacklog(end), saleLag: [{ avg: { lagTime: 190_000 } }] };
    expect((await replay(end, normal, empty)).pending).toEqual([]);

    const stalled = await replay(end, { saleBacklog: windowBacklog(end) }, empty);
    expect(stalled.pending).toEqual([expect.objectContaining({
      title: expect.stringContaining("queue stalled"),
      detail: expect.stringContaining("/queues/view/8e86063a0b99487b8035f7b53d4e3d98/metrics"),
    })]);
    const sparse = await replay(end + poll, { saleBacklog: windowBacklog(end + poll).slice(1) }, { ...stalled, pending: [] });
    expect(sparse.active["sale-stall"]).toBe(true);
    expect(sparse.pending).toEqual([]);

    const terminal = { dimensions: bucket(end), sum: { billableOperations: 2 } };
    const deadLetters = await replay(end + poll, { saleLag: normal.saleLag, saleDeadLetters: [terminal] }, sparse);
    expect(deadLetters.active["sale-stall"]).toBe(false);
    expect(deadLetters.pending).toEqual([expect.objectContaining({
      title: expect.stringContaining("retries exhausted"),
      detail: expect.stringMatching(/2 writes to the dead-letter queue.*\n.*\/queues\/view\/1d9817f7210d438cbe5166c0d2550b9c\/metrics/),
    })]);
    const noData = await replay(end + 2 * poll, {}, { ...deadLetters, pending: [] });
    const sameBurst = { ...terminal, dimensions: bucket(end + 2 * poll) };
    const repeated = await replay(end + 3 * poll, { saleDeadLetters: [sameBurst, terminal] }, noData);
    expect(repeated.pending).toEqual([]);

    const newBurst = { ...terminal, dimensions: bucket(end + 6 * poll) };
    const nextIncident = await replay(end + 7 * poll, {
      saleLag: [{ avg: { lagTime: 600_000 } }], saleDeadLetters: [newBurst, sameBurst, terminal],
    }, repeated);
    expect(nextIncident.pending.map(({ title }: { title: string }) => title)).toEqual([
      "Game Data API production — price-drop webhook queue stalled",
      "Game Data API production — price-drop webhook queue retries exhausted",
    ]);
  });
});
