import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`test/fixtures/optloop-${name}.json`, root), "utf8"));
const tmp = mkdtempSync(join(tmpdir(), "gda-optloop-"));
const base =
  "# Cost / Performance / CX loop\n\n| Project | TTFB ms |\n|---|---:|\n| game-data-api | 179 |";
const report = join(tmp, "REPORT.md");
const script = fileURLToPath(new URL("scripts/optloop-scorecard.mjs", root));
writeFileSync(report, `${base}\n`);
after(() => rmSync(tmp, { recursive: true, force: true }));

function invoke({
  card = fixture("scorecard"),
  ops = fixture("operations"),
  funnel = null,
  source = "fixture",
  at = "2026-12-05T07:00:00Z",
} = {}) {
  const args = ["--report", report, "--at", at];
  if (source) args.push("--source", source);
  for (const [label, value] of [
    ["scorecard", card],
    ["measurements", ops],
    ["funnel", funnel],
  ]) {
    if (value === null) continue;
    const path = join(tmp, `${label}.json`);
    writeFileSync(path, JSON.stringify(value));
    args.push(`--${label}`, path);
  }
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
}

function run(options) {
  const result = invoke(options);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return result.stdout;
}

function winterSale() {
  const card = fixture("scorecard");
  card.asOf = "2026-12-21T07:45:00Z";
  card.funnel = fixture("winter-sale");
  return { card, funnel: fixture("winter-sale"), ops: null, at: "2026-12-21T07:50:00Z" };
}

test("appends the fixture scorecard to the existing Optloop report", () => {
  const card = fixture("scorecard");
  card.funnel.data[1].email = "private-marker@example.invalid";
  card.revenue.byPlan[0].subscription = "sub_private_marker";
  const ops = fixture("operations");
  ops.week.d1.query = "private query marker";
  const report = run({ card, ops, funnel: fixture("scorecard").funnel });
  assert.ok(report.startsWith(`${base}\n\n### Game Data API`));
  assert.match(report, /synthetic fixture/);
  assert.match(report, /2026-11-28T00:00:00.000Z to 2026-12-05T00:00:00.000Z/);
  assert.match(report, /Cohort ages at capture: 6\.0–150\.0 hours/);
  assert.match(report, /Closed-week counts reconcile/);
  assert.match(report, /Accepted signup attempts \| 8/);
  assert.match(report, /Issued accounts \| 4 \| 8 attempts \| 50\.0%/);
  assert.match(report, /Activated accounts \| 3 \| 4 issued \| 75\.0%/);
  assert.match(report, /Paid accounts \| 1 \| 4 issued \| 25\.0%/);
  assert.match(report, /No tagged signups in the closed UTC week/);
  assert.match(
    report,
    /Closed-week total\*\* \| — \| 0 \| 0 \/ 0 \(—\) \| 0 \/ 0 \(—\) \| 0 \/ 0 \(—\)/,
  );
  assert.match(report, /Starter · \$29\.00/);
  assert.match(report, /monthly target · \$4,971\.00/);
  assert.match(report, /Infrastructure · \$3\.50 \(billing attribution\)/);
  assert.match(report, /AI · \$0\.70 \(provider usage estimate\)/);
  assert.match(report, /30-day cost run rate · \$18\.00/);
  assert.match(report, /Gross MRR less 30-day cost run rate · \$11\.00/);
  assert.match(report, /167 observed \/ 168 expected/);
  assert.match(report, /Workers Analytics \| 95,000 ms across 168 invocations/);
  assert.match(report, /D1 Analytics \| 26,900,000 rows read \/ 5,770,000 rows written/);
  assert.match(
    report,
    /R2 Analytics \| HEAD 17,624, GET 41, LIST 10, PUT 11,245, DELETE Unavailable/,
  );
  assert.match(report, /12,044 events \/ 4,050,220 bytes/);
  assert.match(report, /69,578 events \/ 12,048,722 bytes/);
  assert.match(report, /build `0123456789abcdef0123456789abcdef01234567`/);
  assert.match(report, /1 observed \/ 1 expected/);
  assert.match(report, /200 events \/ bytes unavailable/);
  assert.doesNotMatch(report, /private.marker/);
});

test("renders reconciled sale cohorts with exact denominators and a partial opening day", () => {
  const inputs = winterSale();
  inputs.card.funnel.saleSignupCohort.data[2].account = "private-tagged-marker";
  const report = run(inputs);
  assert.match(report, /Accepted signup attempts \| 16/);
  assert.match(report, /Daily tagged counts reconcile with the independent operator funnel/);
  assert.match(report, /2026-12-17T18:00:00Z.*partial sale day.*before and after opening/);
  assert.match(
    report,
    /\| 2026-12-17 \| 4 \| 3 \| 2 \/ 3 \(66\.7%\) \| 2 \/ 2 \(100\.0%\) \| 1 \/ 2 \(50\.0%\) \|/,
  );
  assert.match(
    report,
    /\| 2026-12-20 \| 1 \| 2 \| 0 \/ 2 \(0\.0%\) \| 0 \/ 0 \(—\) \| 0 \/ 0 \(—\) \|/,
  );
  assert.match(
    report,
    /Closed-week total\*\* \| — \| 6 \| 3 \/ 6 \(50\.0%\) \| 2 \/ 3 \(66\.7%\) \| 1 \/ 3 \(33\.3%\)/,
  );
  assert.doesNotMatch(report, /\| 2026-12-(13|21) \||private-tagged-marker/);
  assert.match(report, /Gross list MRR below measures current subscriptions across all sources/);
  assert.match(report, /Remaining to the \$5,000\.00 monthly target/);
  assert.match(report, /Latest published cost window 2026-11-28.*2026-12-05/);
  assert.match(report, /Infrastructure · \$3\.50/);
  assert.match(report, /Coverage unavailable \(window mismatch\)/);
});

test("keeps a late first payment on its original signup day", () => {
  const inputs = winterSale();
  const paidLine = /\| 2026-12-17 \| 4 \| 3 \| 2 \/ 3 .* \| 2 \/ 2 .* \| 1 \/ 2 \(50\.0%\) \|/;
  for (const funnel of [inputs.card.funnel, inputs.funnel]) {
    Object.assign(funnel.saleSignupCohort.data[2], {
      paidPlans: 0,
      activatedAndPaid: 0,
      paidConversionRate: 0,
    });
    Object.assign(funnel.data[3], { paidPlans: 1, activatedAndPaid: 1 });
    Object.assign(funnel.week.counts, { paidPlans: 2, activatedAndPaid: 2 });
    funnel.week.paidConversionRate = 0.25;
  }
  assert.doesNotMatch(run(inputs), paidLine);
  assert.match(run(winterSale()), paidLine);
});

test("withholds missing or inconsistent tagged cohorts independently of other figures", () => {
  const missing = winterSale();
  delete missing.funnel.saleSignupCohort;
  const missingReport = run(missing);
  assert.match(
    missingReport,
    /Tagged conversion unavailable \(tagged aggregate missing or invalid/,
  );
  assert.match(missingReport, /Paid accounts \| 3 \| 8 issued/);
  assert.match(missingReport, /Total · \$29\.00/);
  assert.doesNotMatch(missingReport, /No tagged signups|Closed-week total\*\*/);

  const shifted = winterSale();
  shifted.funnel.saleSignupCohort.data[1].signupAttempts++;
  shifted.funnel.saleSignupCohort.data[2].signupAttempts--;
  shifted.funnel.saleSignupCohort.data[2].keyIssuanceRate = 1;
  assert.match(run(shifted), /Tagged conversion unavailable \(daily tagged counts disagree/);

  const exceedsSitewide = winterSale();
  for (const source of [exceedsSitewide.card.funnel, exceedsSitewide.funnel]) {
    source.saleSignupCohort.data[1].signupAttempts = 4;
  }
  assert.match(
    run(exceedsSitewide),
    /Tagged conversion unavailable \(tagged stages do not reconcile/,
  );
});

function scheduledReport(mode) {
  const { card, funnel, at } = winterSale();
  delete card.fixture;
  delete funnel.fixture;
  const output = join(tmp, `production-${mode}.md`);
  writeFileSync(output, "Previous report\n", { mode: 0o600 });
  const mockFetch = `
    Date.now = () => Date.parse(${JSON.stringify(at)});
    const card = ${JSON.stringify(card)};
    const funnel = ${JSON.stringify(funnel)};
    const mode = ${JSON.stringify(mode)};
    let funnelReads = 0;
    globalThis.fetch = async (url, { headers }) => {
      if (url.endsWith("/scorecard")) {
        return Response.json(mode === "malformed" ? { invalid: headers.Authorization } : card);
      }
      funnelReads++;
      if (mode === "unavailable" || (mode === "recovers" && funnelReads === 1)) {
        return new Response(headers.Authorization, { status: 503 });
      }
      const current = structuredClone(funnel);
      if (mode === "mismatch" || (mode === "recovers" && funnelReads === 2)) {
        current.saleSignupCohort.data[2].signupAttempts++;
      }
      return Response.json(current);
    };
  `;
  const preload = "data:text/javascript;base64," + Buffer.from(mockFetch).toString("base64");
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      preload,
      script,
      "--report",
      report,
      "--source",
      "operator",
      "--fetch-production",
      "--output",
      output,
    ],
    {
      encoding: "utf8",
      timeout: 10_000,
      env: { GDA_ADMIN_TOKEN: "synthetic-optloop-credential" },
    },
  );
  assert.ifError(result.error);
  assert.equal(result.stdout, "");
  assert.equal(statSync(output).mode & 0o777, 0o600);
  return { status: result.status, stderr: result.stderr, markdown: readFileSync(output, "utf8") };
}

test("the scheduled report recovers after a transient failure and a mismatched pair", () => {
  const { status, stderr, markdown } = scheduledReport("recovers");
  assert.equal(status, 0, stderr);
  assert.equal(stderr, "");
  assert.match(markdown, /Daily tagged counts reconcile with the independent operator funnel/);
  assert.match(markdown, /2026-12-17T18:00:00Z.*partial sale day/);
});

test("persistent scheduled failures leave the previous private report intact", () => {
  for (const [mode, reason] of [
    ["unavailable", "Could not read the production funnel aggregate."],
    ["malformed", "Could not read the production scorecard aggregate."],
    [
      "mismatch",
      "Could not reconcile the production Optloop aggregates (daily tagged counts disagree with the independent funnel or are invalid).",
    ],
  ]) {
    const { status, stderr, markdown } = scheduledReport(mode);
    assert.equal(status, 1);
    assert.equal(stderr, `${reason}\n`);
    assert.equal(markdown, "Previous report\n");
  }
});

test("renders confirmed zero counts and zero MRR with undefined rates", () => {
  const card = fixture("scorecard");
  card.funnel.data = [];
  for (const key of Object.keys(card.funnel.week.counts)) card.funnel.week.counts[key] = 0;
  for (const key of ["keyIssuanceRate", "activationRate", "paidConversionRate"])
    card.funnel.week[key] = null;
  for (const plan of card.revenue.byPlan) plan.mrrUsdCents = 0;
  card.revenue.totalMrrUsdCents = 0;
  card.target.remainingUsdCents = 500000;
  card.costCoverage.grossMrrLessMonthlyCostUsdCents = -1800;
  const report = run({ card, funnel: { fixture: true, data: [] } });
  assert.match(report, /Accepted signup attempts \| 0/);
  assert.match(report, /Activated accounts \| 0 \| 0 issued \| —/);
  assert.match(report, /Total · \$0\.00/);
  assert.match(report, /monthly target · \$5,000\.00/);
  assert.match(report, /Gross MRR less 30-day cost run rate · -\$18\.00/);
  assert.match(report, /100,000 rows read \/ 0 rows written/);
  assert.match(report, /GET 0, LIST 2, PUT 0, DELETE 0/);
});

test("keeps unavailable revenue and partial cost separate from funnel results", () => {
  const card = fixture("scorecard");
  card.revenue = { status: "unavailable", totalMrrUsdCents: null, byPlan: null };
  card.target.remainingUsdCents = null;
  card.cost.status = "partial";
  card.cost.window.ai = null;
  card.cost.window.infrastructure.usdCents = 0;
  Object.assign(card.costCoverage, {
    status: "unavailable",
    monthlyCostUsdCents: null,
    grossMrrLessMonthlyCostUsdCents: null,
  });
  const report = run({ card, ops: null });
  assert.match(report, /Paid accounts \| 1 \| 4 issued/);
  assert.match(report, /Independent funnel read unavailable/);
  assert.match(report, /Total · Unavailable/);
  assert.match(report, /monthly target · Unavailable/);
  assert.match(report, /Infrastructure · \$0\.00/);
  assert.match(report, /AI · Unavailable/);
  assert.match(report, /Coverage unavailable \(partial cost\)/);
  assert.match(report, /Measurements unavailable/);
  assert.match(run({ card: null }), /Scorecard unavailable \(missing or invalid aggregate\)/);
});

test("labels the infrastructure subtotal and withholds cost coverage", () => {
  const card = fixture("scorecard");
  card.cost.status = "partial";
  card.cost.window.infrastructureSubtotal = card.cost.window.infrastructure;
  card.cost.window.infrastructure = null;
  const report = run({ card });
  assert.match(report, /Infrastructure · Unavailable/);
  assert.match(report, /Infrastructure subtotal · \$3\.50 \(billing attribution\)/);
  assert.match(report, /AI · \$0\.70/);
  assert.match(report, /Coverage unavailable \(partial cost\)/);
  assert.doesNotMatch(report, /30-day cost run rate/);
});

test("gates production values on a recent live capture", () => {
  const card = fixture("scorecard");
  delete card.fixture;
  delete card.funnel.fixture;
  const production = { card, ops: null, source: "operator" };
  assert.match(run(production), /private operator aggregates/);
  assert.match(run(production), /Starter · \$29\.00/);
  card.mode = "test";
  assert.match(run(production), /Production scorecard unavailable \(test mode\)/);
  assert.doesNotMatch(run(production), /\$29\.00/);
  card.mode = "live";
  card.asOf = "2026-12-04T06:00:00Z";
  assert.match(run(production), /stale capture/);
  card.asOf = "2026-12-04T23:59:59Z";
  assert.match(run(production), /capture and report window mismatch/);
  card.asOf = "2026-12-05T07:00:01Z";
  assert.match(run(production), /capture is in the future/);
});

test("requires explicit provenance and rejects fixtures in operator mode", () => {
  const card = fixture("scorecard");
  const ops = fixture("operations");
  const funnel = card.funnel;
  for (const [options, message] of [
    [{ source: null }, /--source fixture\|operator/],
    [{ source: "operator", card, ops: null }, /unmarked scorecard aggregate/],
    [{ source: "operator", card: null, ops }, /unmarked measurements aggregate/],
    [{ source: "operator", card: null, ops: null, funnel }, /unmarked funnel aggregate/],
    [{ card: { ...card, fixture: undefined }, ops: null }, /Mark the synthetic scorecard input/],
  ]) {
    const result = invoke(options);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, message);
  }
});

test("rejects mismatched windows independently", () => {
  const card = fixture("scorecard");
  const ops = fixture("operations");
  card.funnel.week.fromDay = "2026-11-27";
  card.cost.window.start = "2026-11-27T00:00:00Z";
  ops.week.end = "2026-12-05T01:00:00Z";
  const report = run({ card, ops });
  assert.match(report, /Conversion unavailable \(cohort window mismatch\)/);
  assert.match(
    report,
    /#### Winter Sale signup conversion\n\nTagged conversion unavailable \(sitewide conversion is unavailable\)/,
  );
  assert.match(report, /Coverage unavailable \(window mismatch\)/);
  assert.match(report, /Measurements unavailable \(window mismatch\)/);
  assert.doesNotMatch(report, /\$18\.00|95,000 ms/);
  assert.match(report, /Starter · \$29\.00/);
  assert.match(report, /34,546 ms/);
});

test("keeps measured cron slots when invocation analytics is unavailable", () => {
  const ops = fixture("operations");
  ops.week.cron.invocations = null;
  ops.week.cron.wallP95Ms = null;
  const report = run({ ops });
  assert.match(report, /167 observed \/ 168 expected/);
  assert.match(report, /Workers Analytics \| Unavailable across Unavailable invocations/);
});

test("leaves implausible cron slots unavailable", () => {
  const ops = fixture("operations");
  ops.week.cron.observedSlots = 170;
  ops.currentBuild.cron.invocations = 0;
  ops.currentBuild.cron.wallP95Ms = null;
  const report = run({ ops });
  assert.match(report, /Unavailable observed \/ 168 expected/);
  assert.match(report, /Unavailable observed \/ 1 expected/);
});

test("rejects a future, old, reversed or oversized current-build window and an invalid commit", () => {
  for (const fields of [
    { end: "2026-12-05T07:01:00Z" },
    { start: "2026-12-04T05:00:00Z", end: "2026-12-04T06:00:00Z" },
    { start: "2026-12-05T01:00:01Z" },
    { start: "2026-12-04T00:00:00Z" },
    { commit: "f4ae415" },
  ]) {
    const ops = fixture("operations");
    Object.assign(ops.currentBuild, fields);
    const report = run({ ops });
    assert.match(report, /95,000 ms across 168 invocations/);
    assert.match(report, /#### Current-build operations[\s\S]*Measurements unavailable/);
    assert.doesNotMatch(report, /34,546 ms|f4ae415/);
  }
});

test("requires both daily reconciliation and valid scorecard totals", () => {
  const card = fixture("scorecard");
  const funnel = fixture("scorecard").funnel;
  assert.match(
    run({ card, funnel: { fixture: true, data: "invalid" } }),
    /operator funnel and scorecard do not reconcile/,
  );
  funnel.data[1].signupAttempts++;
  funnel.data[2].signupAttempts--;
  assert.match(run({ card, funnel }), /operator funnel and scorecard do not reconcile/);
  card.funnel.week.activationRate = 1;
  assert.match(run({ card }), /rates disagree with their cohort counts/);
  card.funnel.week.counts.keysIssued++;
  assert.match(run({ card }), /weekly counts disagree with the scorecard cohorts/);
  card.revenue.totalMrrUsdCents = 3000;
  const report = run({ card });
  assert.match(report, /Total · Unavailable/);
  assert.match(report, /Gross MRR less 30-day cost run rate · Unavailable/);
});
