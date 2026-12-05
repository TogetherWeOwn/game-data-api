import assert from "node:assert/strict";
import { test } from "node:test";
import { captureDay, reconcile } from "./read-workers-ai-cost.mjs";

const day = "2026-12-06";
const start = Date.parse(day);
const coverage = { from: `${day}T00:00:00Z`, through: "2026-12-07T00:00:00Z" };
const account = "0".repeat(32);
const worker = "game-data-api-production";
const mapping = "catalog-mapping";
const news = "steam-news";
const summary = (count, totalInputTokens, totalNeurons) => [{ count, sum: { totalInputTokens, totalNeurons } }];
const log = (feature, inputTokens, outcome = "succeeded", timestamp = start) => ({
  source: { event: "workers_ai_call", tag: `game-data-api:live:${feature}`, model: "@cf/cloudflare/clef", outcome, inputTokens },
  $metadata: { service: worker, type: "cf-worker" }, timestamp,
});
const billed = (fields = {}) => ({ success: true, result: [{
  ServiceName: "Regular Twitch Neurons (RTN)", BillingAccountId: account, BillingCurrency: "USD",
  ChargePeriodStart: `${day}T00:00:00Z`, ChargePeriodEnd: "2026-12-07T00:00:00Z",
  PricingUnit: "Count", ConsumedUnit: "", ConsumedQuantity: 20_000, PricingQuantity: 10_000, BilledCost: 0.11,
  ...fields,
}] });

async function read({ logs = [log(mapping, 60_000), log(mapping, null, "failed")], tagged = summary(2, 60_000, 1309.08),
  interval = coverage, split = false } = {}) {
  let queries = 0;
  return captureDay({
    day, coverage: interval, account, analyticsToken: "analytics-fixture", logsToken: "logs-fixture", now: start + 87_000_000,
    request: async (url, init) => {
      const body = JSON.parse(init.body);
      if (url.endsWith("/graphql")) {
        assert.match(body.query, /feature0: aiInferenceAdaptiveGroups\(limit: 1, filter: \{ date: \$day tag: "game-data-api:live:catalog-mapping"/);
        assert.match(body.query, /feature1: aiInferenceAdaptiveGroups\(limit: 1, filter: \{ date: \$day tag: "game-data-api:live:steam-news"/);
        assert.deepEqual(body.variables, { day, account });
        return Response.json({ data: { viewer: { accounts: [{
          accountUsage: summary(5, 400_000, 20_000.1), feature0: tagged, feature1: [],
        }] } } });
      }
      assert.equal(init.headers.authorization, "Bearer logs-fixture");
      assert.deepEqual(body.parameters.filters.map(({ value }) => value), [worker, "cf-worker", "workers_ai_call"]);
      const { from, to } = body.timeframe;
      if (split && ++queries === 1) return Response.json({ success: true, result: { events: { count: 150, events: [] } } });
      const events = logs.filter(({ timestamp }) => timestamp >= from && timestamp <= to);
      return Response.json({ success: true, result: { events: { count: events.length, events } } });
    },
  });
}

test("reports actual calls, returned input units, and each feature's share of a comparable daily charge", async () => {
  const snapshot = await read();
  const report = reconcile([snapshot], [billed()]);
  const feature = report.daily[0].features[mapping];
  assert.deepEqual(feature.calls, {
    attempted: 2, succeeded: 1, failed: 1, callsWithInputTokens: 1, inputTokens: 60_000, estimatedNeurons: 1309.08,
  });
  assert.equal(feature.provider.neurons, 1309.08);
  assert.equal(feature.inputTokenGap, null);
  assert.ok(Math.abs(feature.attributableUsd - 0.007199904) < 1e-9);
  assert.equal(report.daily[0].features[news].attributableUsd, 0);
  assert.deepEqual(report.ai, { usdCents: 1, basis: "billing_attribution" });
  assert.equal(JSON.stringify(report).includes(account), false);
});

test("splits capped queries and counts a midpoint event once in the UTC window", async () => {
  const snapshot = await read({ split: true, logs: [
    log(mapping, 0, "succeeded", start + 43_200_000),
    log(mapping, 10, "succeeded", start + 86_400_000),
  ] });
  assert.equal(snapshot.features[mapping].calls.attempted, 1);
  assert.equal(snapshot.features[mapping].calls.callsWithInputTokens, 1);
  assert.equal(snapshot.features[mapping].calls.inputTokens, 0);
});

test("keeps cost unknown for a missing billing day or incomplete measurement window", async () => {
  const snapshot = await read({ interval: null });
  const report = reconcile([snapshot]);
  assert.equal(report.ai, null);
  assert.equal(report.daily[0].ledger, null);
  assert.deepEqual(report.daily[0].features[mapping].gaps, ["incomplete_measurement_window", "missing_ledger_day"]);
  assert.ok(report.daily[0].features[mapping].grossRatedUsd > 0);
});

test("keeps the day incomplete when continuous coverage stops at rollback or resumes later", async () => {
  for (const interval of [
    { ...coverage, through: `${day}T14:00:00Z` },
    { ...coverage, from: `${day}T15:00:00Z` },
  ]) {
    const report = reconcile([await read({ interval })], [billed()]);
    assert.equal(report.daily[0].fullCoverage, false);
    assert.deepEqual(report.daily[0].coverage, interval);
    assert.deepEqual(report.daily[0].features[mapping].gaps, ["incomplete_measurement_window"]);
    assert.equal(report.ai, null);
  }
});

test("keeps cost unknown when provider calls have no rated neurons or token measurements", async () => {
  const snapshot = await read({ logs: [log(mapping, null)], tagged: summary(1, 0, 0) });
  const report = reconcile([snapshot], [billed()]);
  const feature = report.daily[0].features[mapping];
  assert.deepEqual(feature.gaps, ["missing_provider_neurons"]);
  assert.equal(feature.grossRatedUsd, null);
  assert.equal(feature.attributableUsd, null);
  assert.equal(report.ai, null);
});

test("quantifies account and tag discrepancies and leaves the scorecard amount unknown", async () => {
  const snapshot = await read({ logs: [log(mapping, 125)], tagged: summary(2, 123, 0) });
  const report = reconcile([snapshot], [billed({ ConsumedQuantity: 18_000 })]);
  assert.equal(report.ai, null);
  const day = report.daily[0];
  const feature = day.features[mapping];
  assert.ok(Math.abs(day.accountNeuronGap - 2_000.1) < 1e-8);
  assert.equal(feature.callGap, -1);
  assert.equal(feature.inputTokenGap, 2);
  assert.deepEqual(feature.gaps, ["account_neuron_mismatch", "call_count_mismatch", "input_token_mismatch", "missing_provider_neurons"]);
});

test("rejects duplicate ledger days and unsupported resource scopes", async () => {
  const snapshot = await read();
  for (const receipts of [[billed(), billed()], [billed({ ResourceId: "unverified-resource" })]]) {
    const report = reconcile([snapshot], receipts);
    assert.deepEqual(report.daily[0].features[mapping].gaps, ["unsupported_ledger_scope_or_unit"]);
    assert.equal(report.ai, null);
  }
  assert.throws(() => reconcile([snapshot, snapshot], [billed()]), /contiguous UTC days/);
});
