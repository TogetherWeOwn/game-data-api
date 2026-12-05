import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { z } from "zod";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const OFFSET = 7 * 60_000;
const TARGET = 500_000;
const PLANS = ["starter", "pro", "business"];
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const duration = z.number().finite().nonnegative();
const status = z.enum(["available", "partial", "unavailable"]);
const instant = z.iso.datetime().refine((value) => Number.isFinite(Date.parse(value)));
const window = z.object({ start: instant, end: instant });
const cents = count.nullable();
const counts = {
  signupAttempts: count, keysIssued: count, firstCalls: count, paidPlans: count, activatedAndPaid: count,
};
const stages = Object.keys(counts);
const cohorts = z.object({ day: z.iso.date(), ...counts }).array().max(90);
const cohortWeek = z.object({
  fromDay: z.iso.date(), throughDay: z.iso.date(), counts: z.object(counts),
  keyIssuanceRate: z.number().nullable(), activationRate: z.number().nullable(), paidConversionRate: z.number().nullable(),
});
const amount = z.object({ usdCents: count, basis: z.enum(["billing_attribution", "provider_usage_estimate"]) });
const scorecardSchema = z.object({
  asOf: instant,
  mode: z.enum(["test", "live"]),
  funnel: z.object({ data: cohorts, week: cohortWeek }),
  revenue: z.object({
    status: z.enum(["available", "unavailable"]), totalMrrUsdCents: cents,
    byPlan: z.object({ plan: z.enum(PLANS), mrrUsdCents: count }).array().length(3).nullable(),
    basis: z.literal("gross_list").optional(),
  }),
  target: z.object({ monthlyUsdCents: z.literal(TARGET), remainingUsdCents: cents }),
  cost: z.object({
    status, window: window.extend({
      infrastructure: amount.nullable(), infrastructureSubtotal: amount.optional(), ai: amount.nullable(),
    }).refine(({ infrastructure, infrastructureSubtotal }) => !infrastructure || !infrastructureSubtotal).nullable(),
  }),
  costCoverage: z.object({
    status: z.enum(["available", "unavailable"]), monthlyCostUsdCents: cents,
    grossMrrLessMonthlyCostUsdCents: z.number().int().nullable(), basis: z.literal("30_day_cost_run_rate"),
  }),
});
const logVolume = z.object({ events: count.nullable(), bytes: count.nullable() });
const operations = window.extend({
  environment: z.literal("production"),
  cron: z.object({ observedSlots: count.nullable(), invocations: count.nullable(), wallP95Ms: duration.nullable() }).nullish(),
  d1: z.object({ rowsRead: count.nullable(), rowsWritten: count.nullable() }).nullish(),
  r2: z.object({
    head: count.nullable().optional(), get: count.nullable().optional(), list: count.nullable().optional(),
    put: count.nullable().optional(), delete: count.nullable().optional(),
  }).nullish(),
  logs: z.object({ invocation: logVolume.nullish(), application: logVolume.nullish() }).nullish(),
});
const currentOperations = operations.extend({ commit: z.string().regex(/^[a-f0-9]{40}$/) });

const integer = new Intl.NumberFormat("en-US");
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const fmt = (value) => value == null ? "Unavailable" : integer.format(value);
const money = (value) => value == null ? "Unavailable" : usd.format(value / 100);
const iso = (value) => new Date(value).toISOString();
const rate = (num, den) => den === 0 ? null : num / den;
const pct = (num, den) => den === 0 ? "—" : `${(100 * num / den).toFixed(1)}%`;
const matchingWindow = (other, start, end) => Date.parse(other.start) === start && Date.parse(other.end) === end;

function cohortTotals(rows, first, last) {
  const selected = rows.filter(({ day }) => day >= first && day <= last);
  if (new Set(selected.map(({ day }) => day)).size !== selected.length) return null;
  const totals = Object.fromEntries(stages.map((key) => [key, 0]));
  for (const row of selected) {
    if (row.keysIssued > row.signupAttempts || row.firstCalls > row.keysIssued || row.paidPlans > row.keysIssued
        || row.activatedAndPaid > Math.min(row.firstCalls, row.paidPlans)
        || row.firstCalls + row.paidPlans - row.activatedAndPaid > row.keysIssued) return null;
    for (const key of stages) totals[key] += row[key];
  }
  return stages.every((key) => Number.isSafeInteger(totals[key])) ? totals : null;
}

function conversionLines(card, funnel, start, end) {
  const first = iso(start).slice(0, 10);
  const last = iso(end - DAY).slice(0, 10);
  const { week, data } = card.funnel;
  if (week.fromDay !== first || week.throughDay !== last) return ["Conversion unavailable (cohort window mismatch)."];
  const totals = cohortTotals(data, first, last);
  if (!totals || !stages.every((key) => totals[key] === week.counts[key])) {
    return ["Conversion unavailable (weekly counts disagree with the scorecard cohorts)."];
  }
  const { signupAttempts, keysIssued, firstCalls, paidPlans, activatedAndPaid } = totals;
  if (week.keyIssuanceRate !== rate(keysIssued, signupAttempts) || week.activationRate !== rate(firstCalls, keysIssued)
      || week.paidConversionRate !== rate(paidPlans, keysIssued)) {
    return ["Conversion unavailable (rates disagree with their cohort counts)."];
  }
  let reconciliation = "Independent funnel read unavailable.";
  if (funnel !== null) {
    const parsed = z.object({ data: cohorts }).safeParse(funnel);
    const independent = parsed.success ? cohortTotals(parsed.data.data, first, last) : null;
    const rowsByDay = new Map(parsed.success ? parsed.data.data.map((row) => [row.day, row]) : []);
    const matching = independent && stages.every((key) => independent[key] === totals[key]) && data
      .filter(({ day }) => day >= first && day <= last)
      .every((row) => stages.every((key) => row[key] === (rowsByDay.get(row.day)?.[key] ?? 0)));
    if (!matching) return ["Conversion unavailable (operator funnel and scorecard do not reconcile)."];
    reconciliation = "Closed-week counts reconcile with the independent operator funnel.";
  }
  const age = (Date.parse(card.asOf) - end) / HOUR;
  return [
    "#### Signup conversion",
    "",
    `Source: operator scorecard funnel. Cohort ages at capture: ${age.toFixed(1)}–${(age + 144).toFixed(1)} hours since each UTC signup day closed.`,
    reconciliation,
    "A dash in the Rate column means no denominator applies or the eligible count is zero.",
    "",
    "| Stage | Count | Denominator | Rate |",
    "|---|---:|---|---:|",
    `| Accepted signup attempts | ${fmt(signupAttempts)} | — | — |`,
    `| Issued accounts | ${fmt(keysIssued)} | ${fmt(signupAttempts)} attempts | ${pct(keysIssued, signupAttempts)} |`,
    `| Activated accounts | ${fmt(firstCalls)} | ${fmt(keysIssued)} issued | ${pct(firstCalls, keysIssued)} |`,
    `| Paid accounts | ${fmt(paidPlans)} | ${fmt(keysIssued)} issued | ${pct(paidPlans, keysIssued)} |`,
    `| Activated and paid | ${fmt(activatedAndPaid)} | ${fmt(keysIssued)} issued | ${pct(activatedAndPaid, keysIssued)} |`,
  ];
}

function revenueLines({ asOf, revenue, target }, mrr) {
  const byPlan = new Map(revenue.byPlan?.map(({ plan, mrrUsdCents }) => [plan, mrrUsdCents]));
  return [
    "#### Gross list MRR",
    "",
    `Source: Stripe via the operator scorecard. Subscription snapshot at ${asOf}.`,
    "",
    ...PLANS.map((plan) => `- ${plan[0].toUpperCase() + plan.slice(1)} · ${money(mrr === null ? null : byPlan.get(plan))}`),
    `- Total · ${money(mrr)}`,
    `- Remaining to the ${money(TARGET)} monthly target · ${money(mrr === null ? null : target.remainingUsdCents)}`,
  ];
}

function costLines({ cost, costCoverage }, start, end, mrr) {
  const lines = ["#### Attributable cost coverage", "", "Source: operator scorecard cost snapshot."];
  if (cost.status === "unavailable" || !cost.window) return [...lines, "Coverage unavailable (no attributable cost window)."];
  if (!matchingWindow(cost.window, start, end)) {
    return [...lines, `Coverage unavailable (window mismatch). Cost window ${cost.window.start} to ${cost.window.end}.`];
  }
  const { infrastructure, infrastructureSubtotal, ai } = cost.window;
  const component = (value) => value ? `${money(value.usdCents)} (${value.basis.replaceAll("_", " ")})` : "Unavailable";
  lines.push(`Window ${iso(start)} to ${iso(end)}.`, "", `- Infrastructure · ${component(infrastructure)}`);
  if (infrastructureSubtotal) lines.push(`- Infrastructure subtotal · ${component(infrastructureSubtotal)}`);
  lines.push(`- AI · ${component(ai)}`);
  if (cost.status !== "available" || !infrastructure || !ai) {
    return [...lines, "- Coverage unavailable (partial cost)."];
  }
  const monthly = Math.round((infrastructure.usdCents + ai.usdCents) * 30 * DAY / (end - start));
  const validCost = Number.isSafeInteger(monthly) && monthly === costCoverage.monthlyCostUsdCents;
  const gap = mrr !== null && validCost && costCoverage.status === "available"
    && costCoverage.grossMrrLessMonthlyCostUsdCents === mrr - monthly ? mrr - monthly : null;
  return [...lines, `- 30-day cost run rate · ${money(validCost ? monthly : null)}`, `- Gross MRR less 30-day cost run rate · ${money(gap)}`];
}

function operationLines(label, receipt, permitted) {
  const lines = [`#### ${label}`, ""];
  if (!receipt) return [...lines, "Measurements unavailable."];
  lines.push(`Production UTC window ${receipt.start} to ${receipt.end}${receipt.commit ? ` · build \`${receipt.commit}\`` : ""}.`, "");
  if (!permitted) return [...lines, "Measurements unavailable (window mismatch)."];
  const slotsThrough = (date) => Math.ceil((Date.parse(date) - OFFSET) / HOUR);
  const expected = slotsThrough(receipt.end) - slotsThrough(receipt.start);
  const { cron, d1, r2, logs } = receipt;
  const slots = cron?.observedSlots;
  const invocations = cron?.invocations;
  const validSlots = slots != null && slots <= expected && (invocations == null || slots <= invocations);
  const cronP95 = invocations > 0 && cron.wallP95Ms !== null ? `${fmt(cron.wallP95Ms)} ms` : "Unavailable";
  const log = (type) => {
    const reading = logs?.[type];
    const events = reading?.events == null ? "Event count unavailable" : `${fmt(reading.events)} events`;
    const bytes = reading?.bytes == null ? "bytes unavailable" : `${fmt(reading.bytes)} bytes`;
    return `${events} / ${bytes}`;
  };
  return [
    ...lines,
    "| Signal | Source | Measurement |",
    "|---|---|---|",
    `| Cron slots | Schedule and Workers Logs cron summaries | ${fmt(validSlots ? slots : null)} observed / ${fmt(expected)} expected |`,
    `| Cron invocation wall p95 | Workers Analytics | ${cronP95} across ${fmt(invocations)} invocations |`,
    `| D1 | D1 Analytics | ${fmt(d1?.rowsRead)} rows read / ${fmt(d1?.rowsWritten)} rows written |`,
    `| R2 | R2 Analytics | ${["head", "get", "list", "put", "delete"].map((verb) => `${verb.toUpperCase()} ${fmt(r2?.[verb])}`).join(", ")} |`,
    `| Invocation logs | Workers Observability retained events, payload size estimate | ${log("invocation")} |`,
    `| Application logs | Workers Observability retained events, payload size estimate | ${log("application")} |`,
  ];
}

function revenueTotal({ revenue, target }) {
  if (revenue.status !== "available" || revenue.basis !== "gross_list" || !revenue.byPlan
      || new Set(revenue.byPlan.map(({ plan }) => plan)).size !== PLANS.length) return null;
  const total = revenue.byPlan.reduce((sum, { mrrUsdCents }) => sum + mrrUsdCents, 0);
  return Number.isSafeInteger(total) && revenue.totalMrrUsdCents === total
    && target.remainingUsdCents === Math.max(0, TARGET - total) ? total : null;
}

function scorecardLines(raw, funnel, source, now, start, end) {
  const result = scorecardSchema.safeParse(raw);
  if (!result.success) return ["Scorecard unavailable (missing or invalid aggregate)."];
  const card = result.data;
  const captured = Date.parse(card.asOf);
  const header = `Scorecard captured ${card.asOf} (\`${card.mode}\` mode).`;
  if (captured > now) return [header, "Scorecard unavailable (capture is in the future)."];
  if (now - captured >= DAY) return [header, "Scorecard unavailable (stale capture, at least 24 hours old)."];
  if (captured < end || captured >= end + DAY) return [header, "Scorecard unavailable (capture and report window mismatch)."];
  if (source === "operator" && card.mode !== "live") return [header, "Production scorecard unavailable (test mode)."];
  const mrr = revenueTotal(card);
  return [
    header, "", ...conversionLines(card, funnel, start, end), "",
    ...revenueLines(card, mrr), "", ...costLines(card, start, end, mrr),
  ];
}

function section(scorecard, funnel, measurements, at, source) {
  const now = Date.parse(at);
  const end = Math.floor(now / DAY) * DAY;
  const start = end - 7 * DAY;
  const week = operations.safeParse(measurements?.week).data;
  const currentBuild = currentOperations.safeParse(measurements?.currentBuild).data;
  const currentStart = Date.parse(currentBuild?.start);
  const currentEnd = Date.parse(currentBuild?.end);
  return [
    "### Game Data API weekly revenue, conversion and operations", "",
    `Input: ${source === "fixture" ? "synthetic fixture" : "private operator aggregates"}.`,
    `Closed UTC signup and operations window ${iso(start)} to ${iso(end)} (end exclusive).`, "",
    ...scorecardLines(scorecard, funnel, source, now, start, end), "",
    ...operationLines("Closed-week operations", week, week && matchingWindow(week, start, end)), "",
    ...operationLines("Current-build operations", currentBuild,
      currentStart < currentEnd && currentEnd <= now && currentEnd > now - DAY && currentEnd - currentStart <= DAY),
  ].join("\n");
}

async function readJson(path, label, source) {
  if (!path) return null;
  let input;
  try {
    input = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new Error(`Could not read ${label} input as JSON.`);
  }
  if (source === "fixture" && input?.fixture !== true) throw new Error(`Mark the synthetic ${label} input with "fixture": true.`);
  if (source === "operator" && input?.fixture !== undefined) throw new Error(`Operator mode requires an unmarked ${label} aggregate.`);
  return input;
}

async function main() {
  const { values } = parseArgs({ options: {
    report: { type: "string" }, scorecard: { type: "string" }, funnel: { type: "string" },
    measurements: { type: "string" }, at: { type: "string", default: iso(Date.now()) },
    source: { type: "string" },
  } });
  if (!values.report || !instant.safeParse(values.at).success || !["fixture", "operator"].includes(values.source)) {
    throw new Error("Usage: node scripts/optloop-scorecard.mjs --report REPORT.md --source fixture|operator [--scorecard FILE] [--funnel FILE] [--measurements FILE] [--at UTC_TIMESTAMP]");
  }
  const report = await readFile(values.report, "utf8").catch(() => { throw new Error("Could not read the Optloop report."); });
  const [scorecard, funnel, measurements] = await Promise.all([
    readJson(values.scorecard, "scorecard", values.source),
    readJson(values.funnel, "funnel", values.source),
    readJson(values.measurements, "measurements", values.source),
  ]);
  process.stdout.write(`${report.trimEnd()}\n\n${section(scorecard, funnel, measurements, values.at, values.source)}\n`);
}

main().catch((error) => {
  console.error(error.code ? "Invalid report arguments." : error.message);
  process.exitCode = 1;
});
