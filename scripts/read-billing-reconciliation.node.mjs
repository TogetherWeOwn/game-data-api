import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { pollBilling, pollSignupDelivery } from "./read-billing-reconciliation.mjs";

const code = "billing_failed_checkout_needs_reconciliation";
const codes = ["billing_unlinked_paid_subscription", code, "billing_unmapped_price", "webhook_proof_rejected"];
const now = Date.parse("2026-12-05T07:30:00Z");
const timestamp = now - 900_000;
const worker = "game-data-api-staging";
const account = "a".repeat(32);
const token = "private-test-token";
const event = {
  timestamp,
  source: {
    code, customerId: "cus_fixture", subscriptionId: "sub_fixture", sessionId: "cs_test_fixture",
    email: "buyer@example.test", card: "4242",
  },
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
    await assert.rejects(pollBilling({ ...options, request }), /Workers Logs/);
    assert.equal(await readFile(path, "utf8"), saved);
  }
  await assert.rejects(pollBilling({ ...options, account: "b".repeat(32), request: async () => assert.fail("unexpected query") }), /invalid format, account or Worker/);
  assert.equal(await readFile(path, "utf8"), saved);
  const later = await pollBilling({ ...options, now: now + 86_400_000, request: async () => envelope([]) });
  assert.equal(later.signals[code].count, 0);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).exceptions, []);
});

const signupCodes = ["signup_email_failed", "signup_link_failed", "signup_link_withdraw_failed"];
const signupEvent = (code, timestamp, id) => ({
  ...event, timestamp,
  source: { code, email: "caller@example.test", link: "https://example.test/signup/verify#token=fixture_secret" },
  $metadata: { ...event.$metadata, id },
});
const signupEmail = signupEvent(signupCodes[0], now - 20 * 60_000, "signup-email");
const signupLink = signupEvent(signupCodes[1], now - 10 * 60_000, "signup-link");
const signupWithdrawal = signupEvent(signupCodes[2], signupEmail.timestamp, "signup-withdrawal");

function runMonitor(path, events, { signup = false, fail = false } = {}) {
  const mockFetch = `
    Date.now = () => ${now};
    globalThis.fetch = async (url, { headers }) => {
      const events = ${JSON.stringify(events)};
      if (${fail}) throw new Error([url, headers.authorization, JSON.stringify(events)].join(" "));
      return Response.json({ success: true, result: { events: { count: events.length, events } } });
    };
  `;
  const preload = "data:text/javascript;base64," + Buffer.from(mockFetch).toString("base64");
  const script = fileURLToPath(new URL("./read-billing-reconciliation.mjs", import.meta.url));
  const result = spawnSync(process.execPath, ["--import", preload, script, worker, path, ...(signup ? ["--signup"] : [])], {
    encoding: "utf8", timeout: 10_000, env: { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token },
  });
  assert.ifError(result.error);
  return result;
}

for (const signup of [false, true]) {
  test(`the ${signup ? "signup" : "billing"} CLI prints a redacted operator readout`, async (t) => {
    const path = await reportPath(t);
    const fixture = signup ? signupEmail : event;
    const result = runMonitor(path, [fixture], { signup });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const output = JSON.parse(result.stdout);
    const saved = JSON.parse(await readFile(path, "utf8"));
    const evidence = { code: fixture.source.code, timestamp: new Date(fixture.timestamp).toISOString() };

    assert.deepEqual(output, {
      worker,
      window: saved.window,
      signals: saved.signals,
      ...(signup ? { incident_started_at: null, alert_pending: false } : { new_exceptions: [evidence] }),
    });
    assert.deepEqual(output.signals[evidence.code], {
      count: 1, oldest_at: evidence.timestamp, oldest_age_seconds: (now - fixture.timestamp) / 1000,
    });
    assert.match(saved.observability, new RegExp(account));
    assert.doesNotMatch(result.stdout, new RegExp(
      [account, token, "cus_fixture", "sub_fixture", "cs_test_fixture", "buyer@", "caller@", "fixture_secret",
        "4242", "private-request-id", "log-record-1", "signup-email", "fingerprint"].join("|"),
    ));
  });
}

test("the CLI reports a query failure without printing upstream error details", async (t) => {
  const path = await reportPath(t);
  const result = runMonitor(path, [event], { fail: true });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "Could not read Cloudflare Workers Logs\n");
  await assert.rejects(stat(path), { code: "ENOENT" });
});

test("signup opens one incident across overlapping polls and rearms after a quiet window", async (t) => {
  const path = await reportPath(t);
  const alerts = [];
  let events = [signupEmail, signupWithdrawal];
  const options = {
    worker, path, account, token, now,
    notify: async (alert) => alerts.push(alert),
    request: async (_url, init) => {
      const { queryId, timeframe, parameters: { filters } } = JSON.parse(init.body);
      assert.equal(queryId, "gda-signup-delivery");
      assert.deepEqual(filters[2].filters.map(({ value }) => value), signupCodes);
      return envelope(events.filter((event) => event.timestamp >= timeframe.from && event.timestamp <= timeframe.to));
    },
  };
  await pollSignupDelivery(options);
  assert.equal(alerts.length, 0, "One failed attempt can emit two codes");

  events = [signupEmail, signupLink, signupWithdrawal, signupEmail];
  const before = await readFile(path, "utf8");
  const dry = await pollSignupDelivery({ ...options, dryRun: true });
  assert.equal(dry.alert_pending, true);
  assert.equal(await readFile(path, "utf8"), before);
  assert.equal(alerts.length, 0);

  const first = await pollSignupDelivery(options);
  assert.equal(first.alert_pending, false);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].title, /signup delivery failures/);
  assert.equal(first.signals.signup_email_failed.count, 1);
  assert.equal(first.signals.signup_email_failed.oldest_age_seconds, 1200);
  assert.equal(first.signals.signup_link_failed.oldest_at, new Date(signupLink.timestamp).toISOString());
  assert.equal(first.signals.signup_link_withdraw_failed.count, 1);
  const later = await pollSignupDelivery({ ...options, now: now + 5 * 60_000 });
  assert.equal(later.signals.signup_email_failed.oldest_age_seconds, 1500);
  events = [signupLink];
  const singleFailure = await pollSignupDelivery({ ...options, now: now + 10 * 60_000 });
  assert.equal(singleFailure.incident_started_at, first.incident_started_at);
  assert.equal(alerts.length, 1);
  const saved = await readFile(path, "utf8");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.doesNotMatch(JSON.stringify({ first, alerts, saved }), /caller@|fixture_secret|signup-email|private-request-id/);

  const quiet = await pollSignupDelivery({ ...options, now: now + 60 * 60_000 });
  assert.equal(quiet.incident_started_at, null);
  events = [signupEmail, signupLink].map((event) => ({ ...event, timestamp: event.timestamp + 70 * 60_000 }));
  await pollSignupDelivery({ ...options, now: now + 70 * 60_000 });
  assert.equal(alerts.length, 2);
  assert.notEqual(alerts[1].id, alerts[0].id);
});

test("a failed signup query preserves the last report and a failed send retries the same incident", async (t) => {
  const path = await reportPath(t);
  const alerts = [];
  const options = { worker, path, account, token, now, request: async () => envelope([signupEmail, signupLink]) };
  await assert.rejects(pollSignupDelivery({
    ...options,
    notify: async (alert) => {
      alerts.push(alert);
      throw new Error("private ops response");
    },
  }), { message: "Could not deliver the signup incident to ops" });
  assert.match(alerts[0].id, /^gda-signup-delivery-game-data-api-staging-\d+$/);
  const pending = await readFile(path, "utf8");
  assert.equal(JSON.parse(pending).alert_pending, true);
  await assert.rejects(pollSignupDelivery({
    ...options, request: async () => new Response("private query response", { status: 503 }),
    notify: async () => assert.fail("Cannot act on a failed query"),
  }), { message: "Could not read Cloudflare Workers Logs" });
  assert.equal(await readFile(path, "utf8"), pending);
  await pollSignupDelivery({ ...options, now: now + 60_000, notify: async (alert) => alerts.push(alert) });
  assert.deepEqual(alerts, [alerts[0], alerts[0]]);
  assert.equal(JSON.parse(await readFile(path, "utf8")).alert_pending, false);
});

test("signup query failures alert when the report goes stale and reuse the delivery ID", async (t) => {
  const path = await reportPath(t);
  const alerts = [];
  const options = { worker, path, account, token, now, notify: async (alert) => alerts.push(alert) };
  await pollSignupDelivery({ ...options, request: async () => envelope([]) });
  const saved = await readFile(path, "utf8");
  const failedQuery = (minutes, dryRun = false) => pollSignupDelivery({
    ...options, now: now + minutes * 60_000, dryRun, request: async () => new Response(null, { status: 503 }),
  });
  await assert.rejects(failedQuery(20), /Could not read Cloudflare Workers Logs/);
  await assert.rejects(failedQuery(30, true), /Could not read Cloudflare Workers Logs/);
  assert.equal(alerts.length, 0);
  await assert.rejects(failedQuery(30), /Could not read Cloudflare Workers Logs/);
  await assert.rejects(failedQuery(40), /Could not read Cloudflare Workers Logs/);
  assert.equal(await readFile(path, "utf8"), saved);
  assert.match(alerts[0].title, /monitor stale/);
  assert.deepEqual(alerts, [alerts[0], alerts[0]]);
  await pollSignupDelivery({ ...options, now: now + 50 * 60_000, request: async () => envelope([]) });
  await assert.rejects(failedQuery(80), /Could not read Cloudflare Workers Logs/);
  assert.notEqual(alerts[2].id, alerts[0].id);
});

test("a capped signup log response is split and the shared boundary is counted once", async (t) => {
  const path = await reportPath(t);
  const boundary = signupEvent(signupCodes[0], now - 20 * 60_000, "boundary");
  const events = Array.from({ length: 101 }, (_, index) =>
    signupEvent(signupCodes[0], boundary.timestamp + (index - 50) * 1000, `row-${index}`));
  events[50] = boundary;
  let queries = 0;
  const report = await pollSignupDelivery({
    worker, path, account, token, now, dryRun: true,
    request: async (_url, init) => {
      queries += 1;
      const { timeframe: { from, to }, limit } = JSON.parse(init.body);
      return envelope(events.filter(({ timestamp }) => timestamp >= from && timestamp <= to).slice(0, limit));
    },
  });
  assert.equal(queries, 3);
  assert.equal(report.signals.signup_email_failed.count, 101);
  assert.equal(report.alert_pending, false);
});
