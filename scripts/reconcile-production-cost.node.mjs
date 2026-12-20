import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  aiTag,
  billingCycles,
  bucket,
  meteredLines,
  normalizeUsage,
  productionDatabase,
  publish,
  reconcileCost,
} from "./reconcile-production-cost.mjs";

const fixturePath = new URL("../test/fixtures/production-cost-2026-12-03.json", import.meta.url);
const fixture = JSON.parse(await readFile(fixturePath, "utf8"));
const clone = () => structuredClone(fixture);
const row = (day, ServiceName, BilledCost, ConsumedQuantity) => ({
  ServiceName,
  ChargeCategory: "Usage",
  ChargePeriodStart: `${day}T00:00:00Z`,
  ChargePeriodEnd: `${new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10)}T00:00:00Z`,
  BillingCurrency: "USD",
  ConsumedQuantity,
  BilledCost,
});

test("frozen Dec 3-4 inputs reproduce the published $5.16 infrastructure and $0 AI window", () => {
  const { scorecard, summary } = reconcileCost(fixture);
  assert.deepEqual(scorecard, {
    mode: "live",
    start: "2026-12-03T00:00:00.000Z",
    end: "2026-12-05T00:00:00.000Z",
    infrastructure: { usdCents: 516, basis: "billing_attribution" },
    ai: { usdCents: 0, basis: "billing_attribution" },
  });
  assert.deepEqual(summary.gaps, []);
  assert.equal(summary.monthlyRunRateUsdCents, 7740);
  assert.ok(Math.abs(summary.infrastructureUsd - 5.16) < 0.005);
});

test("the command reproduces the frozen window from its input file", () => {
  const output = JSON.parse(
    execFileSync(
      process.execPath,
      [
        new URL("./reconcile-production-cost.mjs", import.meta.url).pathname,
        "--input",
        fixturePath.pathname,
      ],
      { encoding: "utf8" },
    ),
  );
  assert.equal(output.scorecard.infrastructure.usdCents, 516);
  assert.equal(output.scorecard.ai.usdCents, 0);
});

test("the production database matches wrangler.jsonc", async () => {
  const config = await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const production = config.slice(config.indexOf('"production"'));
  assert.equal(production.match(/"database_id": "([^"]+)"/)[1], productionDatabase);
});

test("a charge the account analytics do not measure leaves infrastructure partial", () => {
  const input = clone();
  input.usage["2026-12-04"].d1RowsWritten.account *= 1.01;
  input.usage["2026-12-04"].d1RowsWritten.production *= 1.01;
  const { scorecard, summary } = reconcileCost(input);
  assert.equal(scorecard.infrastructure, null);
  assert.equal(scorecard.infrastructureSubtotal.usdCents, 195);
  assert.deepEqual(summary.gaps, [
    {
      day: "2026-12-04",
      line: "D1 - Rows Written (first 50 million included)",
      reason: "account_usage_differs_from_billed",
    },
  ]);
  assert.equal(summary.monthlyRunRateUsdCents, null);
});

test("zero bills and zero production usage are confirmed zeros; unknown paid lines are gaps", () => {
  const input = clone();
  const [, december] = input.billing;
  december.result.push(
    row("2026-12-04", "KV Reads", 2, 10),
    row("2026-12-04", "Some New Service", 0, 5),
  );
  const cpu = december.result.find((item) => item.ServiceName.startsWith("Workers CPU ms"));
  cpu.BilledCost = 1;
  input.usage["2026-12-04"].workerCpuMs = { production: 0, account: cpu.ConsumedQuantity };
  let result = reconcileCost(input);
  assert.equal(result.scorecard.infrastructure.usdCents, 516);
  assert.equal(
    result.lines.find((line) => line.line === "KV Reads").reason,
    "no_production_resource",
  );
  assert.equal(
    result.lines.find((line) => line.line.startsWith("Workers CPU ms") && line.day === "2026-12-04")
      .reason,
    "no_production_usage",
  );
  december.result.push(row("2026-12-04", "Observability Ingestion Extra", 0.5, 1));
  result = reconcileCost(input);
  assert.equal(result.scorecard.infrastructure, null);
  assert.deepEqual(
    result.summary.gaps.map((gap) => gap.reason),
    ["no_production_identifier"],
  );
});

test("paid Workers AI is split by tagged production neurons and is unknown when analytics disagree", () => {
  const input = clone();
  const rtn = input.billing[1].result.find((item) =>
    item.ServiceName.startsWith("Regular Twitch Neurons"),
  );
  Object.assign(rtn, { BilledCost: 1.1, ConsumedQuantity: 100_000 });
  input.usage["2026-12-04"].ai = { production: 25_000, account: 100_000 };
  assert.deepEqual(reconcileCost(input).scorecard.ai, {
    usdCents: 28,
    basis: "billing_attribution",
  });
  input.usage["2026-12-04"].ai.account = 90_000;
  assert.equal(reconcileCost(input).scorecard.ai, null);
});

test("a day whose billing has not landed is refused", () => {
  const input = clone();
  input.billing[1].result = input.billing[1].result.filter(
    (item) => !item.ServiceName.startsWith("Workers CPU ms"),
  );
  assert.throws(() => reconcileCost(input), /2026-12-04 has not landed/);
});

test("billing cycles start on the account anchor day", () => {
  assert.deepEqual(billingCycles(4, "2026-12-05", "2026-12-12"), [
    { from: "2026-12-04", to: "2027-01-04" },
  ]);
  assert.throws(() => billingCycles(31, "2026-12-05", "2026-12-12"), /anchor day 31/);
  assert.deepEqual(billingCycles(4, "2026-12-03", "2026-12-05"), [
    { from: "2026-11-04", to: "2026-12-04" },
    { from: "2026-12-04", to: "2027-01-04" },
  ]);
});

test("analytics rows normalize into production and account quantities", () => {
  const date = "2026-12-05";
  const empty = {
    workers: [],
    d1: [],
    d1Storage: [],
    r2Operations: [],
    r2OperationsProduction: [],
    r2Storage: [],
    queues: [],
    doInvocations: [],
    doPeriodic: [],
    doSql: [],
    ai: [],
  };
  const usage = normalizeUsage(
    [date],
    {
      ...empty,
      workers: [
        {
          dimensions: { date, scriptName: "game-data-api-production", eventType: "fetch" },
          sum: { requests: 10, cpuTimeUs: 5000 },
        },
        {
          dimensions: { date, scriptName: "game-data-api-production", eventType: "tail" },
          sum: { requests: 4, cpuTimeUs: 1000 },
        },
        {
          dimensions: { date, scriptName: "other", eventType: "fetch" },
          sum: { requests: 30, cpuTimeUs: 4000 },
        },
      ],
      d1: [
        {
          dimensions: { date, databaseId: productionDatabase },
          sum: { rowsRead: 7, rowsWritten: 3 },
        },
        { dimensions: { date, databaseId: "other" }, sum: { rowsRead: 1, rowsWritten: 1 } },
      ],
      r2Operations: [
        {
          dimensions: {
            date,
            actionType: "PutObject",
            actionStatus: "success",
            storageClass: "Standard",
          },
          sum: { requests: 2 },
        },
        {
          dimensions: {
            date,
            actionType: "GetObject",
            actionStatus: "userError",
            storageClass: "Standard",
          },
          sum: { requests: 5 },
        },
        {
          dimensions: {
            date,
            actionType: "GetObject",
            actionStatus: "internalError",
            storageClass: "Standard",
          },
          sum: { requests: 9 },
        },
        {
          dimensions: {
            date,
            actionType: "GetObject",
            actionStatus: "success",
            storageClass: "InfrequentAccess",
          },
          sum: { requests: 3 },
        },
      ],
      r2OperationsProduction: [
        {
          dimensions: {
            date,
            actionType: "PutObject",
            actionStatus: "success",
            storageClass: "Standard",
          },
          sum: { requests: 2 },
        },
      ],
      r2Storage: [
        {
          dimensions: {
            datetime: `${date}T00:00:00Z`,
            bucketName: "game-data-api-production-data",
          },
          max: { payloadSize: 100, metadataSize: 1 },
        },
        {
          dimensions: {
            datetime: `${date}T00:10:00Z`,
            bucketName: "game-data-api-production-data",
          },
          max: { payloadSize: 90, metadataSize: 1 },
        },
        {
          dimensions: { datetime: `${date}T00:10:00Z`, bucketName: "other" },
          max: { payloadSize: 50, metadataSize: 0 },
        },
      ],
      queues: [
        { dimensions: { date, queueId: "q1" }, sum: { billableOperations: 6 } },
        { dimensions: { date, queueId: "q2" }, sum: { billableOperations: 4 } },
      ],
      ai: [
        {
          dimensions: { date, tag: "game-data-api:live:catalog-mapping" },
          sum: { totalNeurons: 12 },
        },
        { dimensions: { date, tag: "" }, sum: { totalNeurons: 8 } },
      ],
    },
    { queues: ["q1"], namespaces: ["n1"] },
  );
  const day = usage[date];
  assert.deepEqual(
    Object.keys(day).sort(),
    [...meteredLines.map(([, metric]) => metric), "ai"].sort(),
  );
  assert.deepEqual(day.workerRequests, { production: 10, account: 40 });
  assert.deepEqual(day.workerCpuMs, { production: 6, account: 10 });
  assert.deepEqual(day.d1RowsWritten, { production: 3, account: 4 });
  assert.deepEqual(day.r2ClassA, { production: 2, account: 2 });
  assert.deepEqual(day.r2ClassB, { production: 0, account: 5 });
  assert.deepEqual(day.r2Storage, { production: 101, account: 151 });
  assert.deepEqual(day.queueOperations, { production: 6, account: 10 });
  assert.deepEqual(day.ai, { production: 12, account: 20 });
  assert.throws(
    () => normalizeUsage([date], empty, { queues: [], namespaces: [] }),
    /production identifiers/,
  );
});

function publishFixture({ current, readback }) {
  const calls = [];
  const request = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", body: init.body });
    if (String(url).endsWith("/v1/admin/scorecard")) return Response.json(readback());
    if ((init.method ?? "GET") === "GET")
      return current === null ? new Response("", { status: 404 }) : new Response(current);
    current = init.method === "DELETE" ? null : init.body;
    return new Response("");
  };
  const env = {
    CF_ACCOUNT_ID: "0".repeat(32),
    CF_TOKEN_ID: "id",
    CF_COST_TOKEN: "token",
    GDA_URL: "https://gda.example",
    GDA_ADMIN_TOKEN: "admin",
  };
  return { calls, request, env, current: () => current };
}

test("publishing saves the prior window, writes once and restores it when the readback disagrees", async () => {
  const out = await mkdtemp(join(tmpdir(), "gda-cost-"));
  const { scorecard } = reconcileCost(fixture);
  const prior = '{"prior":true}\n';
  const ok = publishFixture({
    current: prior,
    readback: () => ({ mode: "live", cost: { window: { ...scorecard, mode: undefined } } }),
  });
  assert.equal(await publish({ scorecard, out, env: ok.env, request: ok.request }), "published");
  assert.equal(await readFile(join(out, "prior-cost.json"), "utf8"), prior);
  assert.match(
    ok.calls[1].url,
    /^https:\/\/0{32}\.r2\.cloudflarestorage\.com\/game-data-api-production-data\/operator\/scorecard-cost-v1\.json$/,
  );
  assert.equal(await publish({ scorecard, out, env: ok.env, request: ok.request }), "unchanged");
  assert.equal(ok.calls.filter((call) => call.method === "PUT").length, 1);

  const bad = publishFixture({
    current: prior,
    readback: () => ({ mode: "live", cost: { window: null } }),
  });
  await assert.rejects(
    publish({ scorecard, out, env: bad.env, request: bad.request }),
    /restored the prior cost window/,
  );
  assert.equal(bad.current(), prior);
});

test("an empty analytics read on a paid line is a gap, not a confirmed zero", () => {
  const input = clone();
  input.usage["2026-12-04"].queueOperations = { production: 0, account: 0 };
  const { scorecard, summary } = reconcileCost(input);
  assert.equal(scorecard.infrastructure, null);
  assert.deepEqual(
    summary.gaps.map((gap) => gap.reason),
    ["no_account_usage_measured"],
  );
});

test("Durable Object row counts are compared as rows, not storage bytes", () => {
  const input = clone();
  const rows = input.billing[1].result.find((item) =>
    item.ServiceName.startsWith("Durable Objects Storage Rows Written"),
  );
  Object.assign(rows, { BilledCost: 1, ConsumedQuantity: 1000 });
  input.usage["2026-12-04"].doRowsWritten = { production: 100, account: 1000 };
  assert.equal(reconcileCost(input).scorecard.infrastructure.usdCents, 526);
});

test("a first publication that fails verification is removed", async () => {
  const out = await mkdtemp(join(tmpdir(), "gda-cost-"));
  const { scorecard } = reconcileCost(fixture);
  const bad = publishFixture({
    current: null,
    readback: () => ({ mode: "live", cost: { window: null } }),
  });
  await assert.rejects(
    publish({ scorecard, out, env: bad.env, request: bad.request }),
    /removed the unverified first publication/,
  );
  assert.equal(bad.calls.at(-1).method, "DELETE");
  await assert.rejects(
    publish({ scorecard, out, env: { ...bad.env, GDA_ADMIN_TOKEN: "" }, request: bad.request }),
    /GDA_ADMIN_TOKEN/,
  );
});

test("production has no binding for a service treated as unused", async () => {
  const config = await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  for (const binding of [
    "kv_namespaces",
    "containers",
    "workflows",
    "vectorize",
    "hyperdrive",
    "browser",
    "images",
    "pipelines",
    "dispatch_namespaces",
    "worker_loaders",
  ]) {
    assert.ok(
      !config.includes(`"${binding}"`),
      `${binding} is bound; attribute its charges before treating them as zero`,
    );
  }
});

test("the production bucket and Workers AI tag match their sources", async () => {
  const config = await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const production = config.slice(config.indexOf('"production"'));
  assert.equal(production.match(/"binding": "DATA", "bucket_name": "([^"]+)"/)[1], bucket);
  const source = await readFile(new URL("../src/workers-ai.ts", import.meta.url), "utf8");
  assert.match(source, /`game-data-api:\$\{mode\}:\$\{feature\}`/);
  assert.match(source, /"live"/);
  assert.equal(aiTag, "game-data-api:live:");
});

test("a paid line whose account analytics disagree with the bill is a gap even with zero production usage", () => {
  const input = clone();
  const cpu = input.billing[1].result.find((item) => item.ServiceName.startsWith("Workers CPU ms"));
  cpu.BilledCost = 1;
  input.usage["2026-12-04"].workerCpuMs = { production: 0, account: 1 };
  assert.deepEqual(
    reconcileCost(input).summary.gaps.map((gap) => gap.reason),
    ["account_usage_differs_from_billed"],
  );
});

test("a missing or nonfinite charge is refused instead of published as free", () => {
  for (const field of ["BilledCost", "ConsumedQuantity"]) {
    for (const invalid of [null, undefined, NaN, Infinity, -1, "", "17"]) {
      const input = clone();
      const rows = input.billing[1].result.find((item) =>
        item.ServiceName.startsWith("D1 - Rows Written"),
      );
      rows[field] = invalid;
      assert.throws(
        () => reconcileCost(input),
        /Unsupported billing row on 2026-12-04: D1 - Rows Written/,
        `${field} ${invalid}`,
      );
    }
  }
});

test("missing or nonfinite usage on a paid line is a gap, not a free line", () => {
  const { account } = fixture.usage["2026-12-04"].d1RowsWritten;
  for (const invalid of [null, undefined, NaN, Infinity, -1, "5"]) {
    for (const measured of [
      { production: invalid, account },
      { production: 0, account: invalid },
    ]) {
      const input = clone();
      input.usage["2026-12-04"].d1RowsWritten = measured;
      const { scorecard, summary } = reconcileCost(input);
      assert.equal(scorecard.infrastructure, null);
      assert.equal(summary.monthlyRunRateUsdCents, null);
      assert.deepEqual(
        summary.gaps.map((gap) => gap.reason),
        ["invalid_measurement"],
      );
    }
  }
});

test("a null analytics sum stays unmeasured when usage is normalized", () => {
  const date = "2026-12-05";
  const d1 = (databaseId, rowsRead) => ({
    dimensions: { date, databaseId },
    sum: { rowsRead, rowsWritten: 1 },
  });
  const operations = (requests) => ({
    dimensions: {
      date,
      actionType: "PutObject",
      actionStatus: "success",
      storageClass: "Standard",
    },
    sum: { requests },
  });
  const storage = (payloadSize) => ({
    dimensions: { datetime: `${date}T00:00:00Z`, bucketName: bucket },
    max: { payloadSize, metadataSize: 1 },
  });
  const day = normalizeUsage(
    [date],
    {
      workers: [
        {
          dimensions: { date, scriptName: "game-data-api-production", eventType: "fetch" },
          sum: { requests: 10, cpuTimeUs: 0 },
        },
      ],
      d1: [d1(productionDatabase, null), d1("other", 5)],
      d1Storage: [],
      r2Operations: [operations(9)],
      r2OperationsProduction: [operations(null)],
      r2Storage: [storage(null), storage(50)],
      queues: [],
      doInvocations: [],
      doPeriodic: [],
      doSql: [],
      ai: [],
    },
    { queues: [], namespaces: [] },
  )[date];
  assert.deepEqual(day.workerCpuMs, { production: 0, account: 0 });
  assert.deepEqual(day.d1RowsRead, { production: NaN, account: NaN });
  assert.deepEqual(day.r2ClassA, { production: NaN, account: 9 });
  assert.deepEqual(day.r2Storage, { production: NaN, account: NaN });
});
