import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pollBilling } from "./read-billing-reconciliation.mjs";

const code = "billing_failed_checkout_needs_reconciliation";
const codes = ["billing_unlinked_paid_subscription", code, "billing_unmapped_price", "webhook_proof_rejected"];
const now = Date.parse("2026-12-05T07:30:00Z");
const timestamp = now - 900_000;
const worker = "game-data-api-staging";
const account = "a".repeat(32);
const token = "private-test-token";
const event = {
  timestamp,
  source: { code, subscriptionId: "sub_fixture", sessionId: "cs_test_fixture", email: "buyer@example.test", card: "4242" },
  $metadata: { id: "log-record-1", requestId: "private-request-id", service: worker, type: "cf-worker" },
};
const envelope = (events) => Response.json({ success: true, result: { events: { count: events.length, events } } });

async function reportPath(t) {
  const dir = await mkdtemp(join(tmpdir(), "billing-readout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "report.json");
}

test("a test-mode billing exception appears once across overlapping polls and leaves safe evidence", async (t) => {
  const path = await reportPath(t);
  const request = async (url, init) => {
    assert.equal(url, `https://api.cloudflare.com/client/v4/accounts/${account}/workers/observability/telemetry/query`);
    assert.equal(init.redirect, "error");
    const body = JSON.parse(init.body);
    assert.equal(body.dry, true);
    assert.equal(body.view, "events");
    assert.deepEqual(body.parameters.filters, [
      { key: "$metadata.service", value: worker, type: "string", operation: "eq" },
      { key: "$metadata.type", value: "cf-worker", type: "string", operation: "eq" },
      { kind: "group", filterCombination: "or", filters: codes.map((value) => ({ key: "code", value, type: "string", operation: "eq" })) },
    ]);
    assert.equal(body.timeframe.to - body.timeframe.from, 86_400_000);
    return envelope([event, event]);
  };
  const first = await pollBilling({ worker, path, account, token, now, request });
  const evidence = { code, timestamp: new Date(timestamp).toISOString() };
  assert.deepEqual(first.new_exceptions, [evidence]);
  assert.deepEqual(first.signals[code], { count: 1, oldest_at: evidence.timestamp, oldest_age_seconds: 900 });
  assert.equal(first.observability, `https://dash.cloudflare.com/${account}/workers/services/view/game-data-api-staging/production/observability`);
  const next = await pollBilling({ worker, path, account, token, now: now + 60_000, request });
  assert.deepEqual(next.new_exceptions, []);
  assert.equal(next.signals[code].count, 1);
  assert.equal(next.signals[code].oldest_age_seconds, 960);
  const saved = await readFile(path, "utf8");
  assert.equal(JSON.parse(saved).exceptions.length, 1);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.doesNotMatch(JSON.stringify({ first, next, saved }), /sub_fixture|cs_test_fixture|buyer@|4242|private-request-id|log-record-1|private-test-token/);
});

test("an empty dry-run reports zeroes and leaves the private report untouched", async (t) => {
  const path = await reportPath(t);
  const production = "game-data-api-production";
  const report = await pollBilling({ worker: production, path, account, token, now, dryRun: true, request: async () => envelope([]) });
  assert.deepEqual(report.new_exceptions, []);
  assert.deepEqual(report.signals, Object.fromEntries(codes.map((code) => [code, { count: 0, oldest_at: null, oldest_age_seconds: null }])));
  await assert.rejects(stat(path), { code: "ENOENT" });
});

test("failed, partial or out-of-scope logs cannot replace the last successful report", async (t) => {
  const path = await reportPath(t);
  const options = { worker, path, account, token, now };
  await pollBilling({ ...options, request: async () => envelope([event]) });
  const saved = await readFile(path, "utf8");
  const failures = [
    async () => new Response("secret upstream body", { status: 503 }),
    async () => Response.json({ success: true, result: { events: { count: 2, events: [event] } } }),
    async () => envelope(Array(100).fill(event)),
    async () => envelope([{ ...event, $metadata: { ...event.$metadata, service: "other-worker" } }]),
  ];
  for (const request of failures) {
    await assert.rejects(pollBilling({ ...options, request }), /Workers Logs|invalid billing log/);
    assert.equal(await readFile(path, "utf8"), saved);
  }
  await assert.rejects(pollBilling({ ...options, account: "b".repeat(32), request: async () => assert.fail("unexpected query") }), /invalid format, account or Worker/);
  assert.equal(await readFile(path, "utf8"), saved);
  const later = await pollBilling({ ...options, now: now + 86_400_000, request: async () => envelope([]) });
  assert.equal(later.signals[code].count, 0);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).exceptions, []);
});
