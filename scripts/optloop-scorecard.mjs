import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { z } from "zod";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const OFFSET = 7 * 60_000;
const TARGET = 500_000;
const PRODUCTION = "https://game-data-api-production.5150.workers.dev";
const SALE_OPEN = "2026-12-17T18:00:00Z";
const SALE_OPEN_DAY = SALE_OPEN.slice(0, 10);
const PRODUCTION_BACKOFF_MS = [0, 250, 1_000];
const PLANS = ["starter", "pro", "business"];
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const duration = z.number().finite().nonnegative();
const status = z.enum(["available", "partial", "unavailable"]);
const instant = z.iso.datetime().refine((value) => Number.isFinite(Date.parse(value)));
const window = z.object({ start: instant, end: instant });
const cents = count.nullable();
const counts = {
  signupAttempts: count,
  keysIssued: count,
  firstCalls: count,
  paidPlans: count,
  activatedAndPaid: count,
};
const stages = Object.keys(counts);
const zeroCounts = Object.fromEntries(stages.map((key) => [key, 0]));
const cohorts = z
  .object({ day: z.iso.date(), ...counts })
  .array()
  .max(90);
const saleCohort = z.object({
  source: z.literal("steam-winter-sale-2026"),
  data: z
    .object({
      day: z.iso.date(),
      ...counts,
      ageDays: count,
      keyIssuanceRate: z.number(),
      activationRate: z.number().optional(),
      paidConversionRate: z.number().optional(),
    })
    .array()
    .max(90),
});
const funnelSchema = z.object({ data: cohorts, saleSignupCohort: z.unknown().optional() });
const cohortWeek = z.object({
  fromDay: z.iso.date(),
  throughDay: z.iso.date(),
  counts: z.object(counts),
  keyIssuanceRate: z.number().nullable(),
  activationRate: z.number().nullable(),
  paidConversionRate: z.number().nullable(),
});
const amount = z.object({
  usdCents: count,
  basis: z.enum(["billing_attribution", "provider_usage_estimate"]),
});
const scorecardSchema = z.object({
  asOf: instant,
  mode: z.enum(["test", "live"]),
  funnel: funnelSchema.extend({ week: cohortWeek }),
  revenue: z.object({
    status: z.enum(["available", "unavailable"]),
    totalMrrUsdCents: cents,
    byPlan: z
      .object({ plan: z.enum(PLANS), mrrUsdCents: count })
      .array()
      .length(3)
      .nullable(),
    basis: z.literal("gross_list").optional(),
  }),
  target: z.object({ monthlyUsdCents: z.literal(TARGET), remainingUsdCents: cents }),
  cost: z.object({
    status,
    window: window
      .extend({
        infrastructure: amount.nullable(),
        infrastructureSubtotal: amount.optional(),
        ai: amount.nullable(),
      })
      .refine(
        ({ infrastructure, infrastructureSubtotal }) => !infrastructure || !infrastructureSubtotal,
      )
      .nullable(),
  }),
  costCoverage: z.object({
    status: z.enum(["available", "unavailable"]),
    monthlyCostUsdCents: cents,
    grossMrrLessMonthlyCostUsdCents: z.number().int().nullable(),
    basis: z.literal("30_day_cost_run_rate"),
  }),
});
const logVolume = z.object({ events: count.nullable(), bytes: count.nullable() });
const operations = window.extend({
  environment: z.literal("production"),
  cron: z
    .object({
      observedSlots: count.nullable(),
      invocations: count.nullable(),
      wallP95Ms: duration.nullable(),
    })
    .nullish(),
  d1: z.object({ rowsRead: count.nullable(), rowsWritten: count.nullable() }).nullish(),
  r2: z
    .object({
      head: count.nullable().optional(),
      get: count.nullable().optional(),
      list: count.nullable().optional(),
      put: count.nullable().optional(),
      delete: count.nullable().optional(),
    })
    .nullish(),
  logs: z.object({ invocation: logVolume.nullish(), application: logVolume.nullish() }).nullish(),
});
const currentOperations = operations.extend({ commit: z.string().regex(/^[a-f0-9]{40}$/) });

const integer = new Intl.NumberFormat("en-US");
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const fmt = (value) => (value == null ? "Unavailable" : integer.format(value));
const money = (value) => (value == null ? "Unavailable" : usd.format(value / 100));
const iso = (value) => new Date(value).toISOString();
const rate = (num, den) => (den === 0 ? null : num / den);
const pct = (num, den) => (den === 0 ? "—" : `${((100 * num) / den).toFixed(1)}%`);
const matchingWindow = (other, start, end) =>
  Date.parse(other.start) === start && Date.parse(other.end) === end;

function validCounts({ signupAttempts, keysIssued, firstCalls, paidPlans, activatedAndPaid }) {
  return (
    keysIssued <= signupAttempts &&
    firstCalls <= keysIssued &&
    paidPlans <= keysIssued &&
    activatedAndPaid <= Math.min(firstCalls, paidPlans) &&
    firstCalls - activatedAndPaid <= keysIssued - paidPlans
  );
}

const sameCounts = (left, right) => stages.every((key) => left[key] === right?.[key]);

function cohortTotals(rows) {
  if (new Set(rows.map(({ day }) => day)).size !== rows.length) return null;
  const totals = { ...zeroCounts };
  for (const row of rows) {
    if (!validCounts(row)) return null;
    for (const key of stages) totals[key] += row[key];
  }
  return stages.every((key) => Number.isSafeInteger(totals[key])) ? totals : null;
}

function closedWeek(rows, start, end) {
  const first = iso(start).slice(0, 10);
  const until = iso(end).slice(0, 10);
  return rows.filter(({ day }) => day >= first && day < until);
}

const saleHeading = ["#### Winter Sale signup conversion", ""];
const saleUnavailable = (issue) => ({
  issue,
  lines: [...saleHeading, `Tagged conversion unavailable (${issue}).`],
});

function saleLines(card, funnel, overall, start, end) {
  const tagged = saleCohort.safeParse(card.funnel.saleSignupCohort);
  const independent = saleCohort.safeParse(funnel?.saleSignupCohort);
  if (!tagged.success || !independent.success)
    return saleUnavailable(
      "tagged aggregate missing or invalid in scorecard or independent funnel",
    );

  const rows = closedWeek(tagged.data.data, start, end).sort((a, b) => a.day.localeCompare(b.day));
  const other = closedWeek(independent.data.data, start, end);
  const totals = cohortTotals(rows);
  const otherByDay = new Map(other.map((row) => [row.day, row]));
  if (
    !totals ||
    rows.length !== other.length ||
    rows.length !== otherByDay.size ||
    !rows.every((row) => sameCounts(row, otherByDay.get(row.day)))
  ) {
    return saleUnavailable(
      "daily tagged counts disagree with the independent funnel or are invalid",
    );
  }

  const overallByDay = new Map(overall.map((row) => [row.day, row]));
  for (const row of rows) {
    const all = overallByDay.get(row.day);
    if (
      !all ||
      stages.some((key) => row[key] > all[key]) ||
      !validCounts(Object.fromEntries(stages.map((key) => [key, all[key] - row[key]])))
    ) {
      return saleUnavailable("tagged stages do not reconcile with the corresponding sitewide day");
    }
    const { day, ageDays, signupAttempts, keysIssued, firstCalls, paidPlans } = row;
    if (
      ageDays !== (end - Date.parse(day)) / DAY ||
      signupAttempts === 0 ||
      row.keyIssuanceRate !== rate(keysIssued, signupAttempts) ||
      row.activationRate !== (rate(firstCalls, keysIssued) ?? undefined) ||
      row.paidConversionRate !== (rate(paidPlans, keysIssued) ?? undefined)
    ) {
      return saleUnavailable(
        "cohort age or rates disagree with their daily counts and capture date",
      );
    }
  }

  const stage = (value, denominator) =>
    `${fmt(value)} / ${fmt(denominator)} (${pct(value, denominator)})`;
  const cells = ({ signupAttempts, keysIssued, firstCalls, paidPlans }) =>
    [
      fmt(signupAttempts),
      stage(keysIssued, signupAttempts),
      stage(firstCalls, keysIssued),
      stage(paidPlans, keysIssued),
    ].join(" | ");
  const includesOpening = start <= Date.parse(SALE_OPEN) && Date.parse(SALE_OPEN) < end;
  return {
    lines: [
      ...saleHeading,
      "Daily tagged counts reconcile with the independent operator funnel and are included in the sitewide totals.",
      "Milestones accrue to the original UTC signup day. First paid conversions count accounts reaching that milestone. Gross list MRR below measures current subscriptions across all sources.",
      "Age counts UTC date boundaries at capture. Each rate shows its eligible denominator, with a dash for zero eligibility.",
      ...(includesOpening
        ? [
            `The sale opened at ${SALE_OPEN}. ${SALE_OPEN_DAY} was a partial sale day. Daily totals combine any tagged signups before and after opening.`,
          ]
        : []),
      ...(rows.length === 0 ? ["No tagged signups in the closed UTC week."] : []),
      "",
      "| Signup day (UTC) | Age (days) | Accepted attempts | Keys issued / attempts | First successful calls / issued | First paid conversions / issued |",
      "|---|---:|---:|---:|---:|---:|",
      ...rows.map((row) => `| ${row.day} | ${row.ageDays} | ${cells(row)} |`),
      `| **Closed-week total** | — | ${cells(totals)} |`,
    ],
  };
}

function conversionLines(card, funnel, start, end) {
  const first = iso(start).slice(0, 10);
  const last = iso(end - DAY).slice(0, 10);
  const { week, data } = card.funnel;
  const unavailable = (issue) => ({
    issue,
    lines: [
      `Conversion unavailable (${issue}).`,
      "",
      ...saleUnavailable("sitewide conversion is unavailable").lines,
    ],
  });
  if (week.fromDay !== first || week.throughDay !== last)
    return unavailable("cohort window mismatch");
  const selected = closedWeek(data, start, end);
  const totals = cohortTotals(selected);
  if (!totals || !sameCounts(totals, week.counts)) {
    return unavailable("weekly counts disagree with the scorecard cohorts");
  }
  const { signupAttempts, keysIssued, firstCalls, paidPlans, activatedAndPaid } = totals;
  if (
    week.keyIssuanceRate !== rate(keysIssued, signupAttempts) ||
    week.activationRate !== rate(firstCalls, keysIssued) ||
    week.paidConversionRate !== rate(paidPlans, keysIssued)
  ) {
    return unavailable("rates disagree with their cohort counts");
  }
  let reconciliation = "Independent funnel read unavailable.";
  let independentFunnel;
  if (funnel !== null) {
    independentFunnel = funnelSchema.safeParse(funnel).data;
    const other = independentFunnel ? closedWeek(independentFunnel.data, start, end) : [];
    const independent = independentFunnel && cohortTotals(other);
    const rowsByDay = new Map(other.map((row) => [row.day, row]));
    const matching =
      independent &&
      sameCounts(independent, totals) &&
      selected.every((row) => sameCounts(row, rowsByDay.get(row.day) ?? zeroCounts));
    if (!matching) return unavailable("operator funnel and scorecard do not reconcile");
    reconciliation = "Closed-week counts reconcile with the independent operator funnel.";
  }
  const age = (Date.parse(card.asOf) - end) / HOUR;
  const sale = saleLines(card, independentFunnel, selected, start, end);
  return {
    issue: sale.issue,
    lines: [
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
      "",
      ...sale.lines,
    ],
  };
}

function revenueLines({ asOf, revenue, target }, mrr) {
  const byPlan = new Map(revenue.byPlan?.map(({ plan, mrrUsdCents }) => [plan, mrrUsdCents]));
  return [
    "#### Gross list MRR",
    "",
    `Source: Stripe via the operator scorecard. Subscription snapshot at ${asOf}.`,
    "",
    ...PLANS.map(
      (plan) =>
        `- ${plan[0].toUpperCase() + plan.slice(1)} · ${money(mrr === null ? null : byPlan.get(plan))}`,
    ),
    `- Total · ${money(mrr)}`,
    `- Remaining to the ${money(TARGET)} monthly target · ${money(mrr === null ? null : target.remainingUsdCents)}`,
  ];
}

function costLines({ asOf, cost, costCoverage }, start, end, mrr) {
  const lines = [
    "#### Attributable cost coverage",
    "",
    "Source: operator scorecard cost snapshot.",
  ];
  if (cost.status === "unavailable" || !cost.window)
    return [...lines, "Coverage unavailable (no attributable cost window)."];
  const { infrastructure, infrastructureSubtotal, ai } = cost.window;
  if (
    Date.parse(cost.window.start) >= Date.parse(cost.window.end) ||
    Date.parse(cost.window.end) > Date.parse(asOf)
  ) {
    return [...lines, "Coverage unavailable (invalid cost window)."];
  }
  const component = (value) =>
    value ? `${money(value.usdCents)} (${value.basis.replaceAll("_", " ")})` : "Unavailable";
  lines.push(
    `Latest published cost window ${cost.window.start} to ${cost.window.end}.`,
    "",
    `- Infrastructure · ${component(infrastructure)}`,
  );
  if (infrastructureSubtotal)
    lines.push(`- Infrastructure subtotal · ${component(infrastructureSubtotal)}`);
  lines.push(`- AI · ${component(ai)}`);
  if (!matchingWindow(cost.window, start, end))
    return [...lines, "- Coverage unavailable (window mismatch)."];
  if (cost.status !== "available" || !infrastructure || !ai) {
    return [...lines, "- Coverage unavailable (partial cost)."];
  }
  const monthly = Math.round(((infrastructure.usdCents + ai.usdCents) * 30 * DAY) / (end - start));
  const validCost = Number.isSafeInteger(monthly) && monthly === costCoverage.monthlyCostUsdCents;
  const gap =
    mrr !== null &&
    validCost &&
    costCoverage.status === "available" &&
    costCoverage.grossMrrLessMonthlyCostUsdCents === mrr - monthly
      ? mrr - monthly
      : null;
  return [
    ...lines,
    `- 30-day cost run rate · ${money(validCost ? monthly : null)}`,
    `- Gross MRR less 30-day cost run rate · ${money(gap)}`,
  ];
}

function operationLines(label, receipt, permitted) {
  const lines = [`#### ${label}`, ""];
  if (!receipt) return [...lines, "Measurements unavailable."];
  lines.push(
    `Production UTC window ${receipt.start} to ${receipt.end}${receipt.commit ? ` · build \`${receipt.commit}\`` : ""}.`,
    "",
  );
  if (!permitted) return [...lines, "Measurements unavailable (window mismatch)."];
  const slotsThrough = (date) => Math.ceil((Date.parse(date) - OFFSET) / HOUR);
  const expected = slotsThrough(receipt.end) - slotsThrough(receipt.start);
  const { cron, d1, r2, logs } = receipt;
  const slots = cron?.observedSlots;
  const invocations = cron?.invocations;
  const validSlots =
    slots != null && slots <= expected && (invocations == null || slots <= invocations);
  const cronP95 =
    invocations > 0 && cron.wallP95Ms !== null ? `${fmt(cron.wallP95Ms)} ms` : "Unavailable";
  const log = (type) => {
    const reading = logs?.[type];
    const events =
      reading?.events == null ? "Event count unavailable" : `${fmt(reading.events)} events`;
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
  if (
    revenue.status !== "available" ||
    revenue.basis !== "gross_list" ||
    !revenue.byPlan ||
    new Set(revenue.byPlan.map(({ plan }) => plan)).size !== PLANS.length
  )
    return null;
  const total = revenue.byPlan.reduce((sum, { mrrUsdCents }) => sum + mrrUsdCents, 0);
  return Number.isSafeInteger(total) &&
    revenue.totalMrrUsdCents === total &&
    target.remainingUsdCents === Math.max(0, TARGET - total)
    ? total
    : null;
}

function scorecardLines(raw, funnel, source, now, start, end) {
  const result = scorecardSchema.safeParse(raw);
  if (!result.success)
    return {
      issue: "missing or invalid aggregate",
      lines: ["Scorecard unavailable (missing or invalid aggregate)."],
    };
  const card = result.data;
  const captured = Date.parse(card.asOf);
  const header = `Scorecard captured ${card.asOf} (\`${card.mode}\` mode).`;
  const unavailable = (issue) => ({ issue, lines: [header, `Scorecard unavailable (${issue}).`] });
  if (captured > now) return unavailable("capture is in the future");
  if (now - captured >= DAY) return unavailable("stale capture, at least 24 hours old");
  if (captured < end || captured >= end + DAY)
    return unavailable("capture and report window mismatch");
  if (source === "operator" && card.mode !== "live")
    return { issue: "test mode", lines: [header, "Production scorecard unavailable (test mode)."] };
  const mrr = revenueTotal(card);
  const conversion = conversionLines(card, funnel, start, end);
  return {
    issue: conversion.issue,
    lines: [
      header,
      "",
      ...conversion.lines,
      "",
      ...revenueLines(card, mrr),
      "",
      ...costLines(card, start, end, mrr),
    ],
  };
}

function section(scorecard, funnel, measurements, at, source) {
  const now = Date.parse(at);
  const end = Math.floor(now / DAY) * DAY;
  const start = end - 7 * DAY;
  const week = operations.safeParse(measurements?.week).data;
  const currentBuild = currentOperations.safeParse(measurements?.currentBuild).data;
  const currentStart = Date.parse(currentBuild?.start);
  const currentEnd = Date.parse(currentBuild?.end);
  const rendered = scorecardLines(scorecard, funnel, source, now, start, end);
  return {
    issue: rendered.issue,
    markdown: [
      "### Game Data API weekly revenue, conversion and operations",
      "",
      `Input: ${source === "fixture" ? "synthetic fixture" : "private operator aggregates"}.`,
      `Closed UTC signup and operations window ${iso(start)} to ${iso(end)} (end exclusive).`,
      "",
      ...rendered.lines,
      "",
      ...operationLines("Closed-week operations", week, week && matchingWindow(week, start, end)),
      "",
      ...operationLines(
        "Current-build operations",
        currentBuild,
        currentStart < currentEnd &&
          currentEnd <= now &&
          currentEnd > now - DAY &&
          currentEnd - currentStart <= DAY,
      ),
    ].join("\n"),
  };
}

async function readJson(path, label, source) {
  if (!path) return null;
  let input;
  try {
    input = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new Error(`Could not read ${label} input as JSON.`);
  }
  if (source === "fixture" && input?.fixture !== true)
    throw new Error(`Mark the synthetic ${label} input with "fixture": true.`);
  if (source === "operator" && input?.fixture !== undefined)
    throw new Error(`Operator mode requires an unmarked ${label} aggregate.`);
  return input;
}

async function productionAggregate(name, schema, token) {
  try {
    const response = await fetch(`${PRODUCTION}/v1/admin/${name}`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    if (response.status === 200) {
      const input = await response.json();
      if (input?.fixture === undefined && schema.safeParse(input).success) return input;
    }
  } catch {}
  throw new Error(`Could not read the production ${name} aggregate.`);
}

async function productionSection(token, measurements) {
  let issue;
  for (const backoff of PRODUCTION_BACKOFF_MS) {
    if (backoff) await delay(backoff);
    const [card, funnel] = await Promise.allSettled([
      productionAggregate("scorecard", scorecardSchema, token),
      productionAggregate("funnel", funnelSchema, token),
    ]);
    if (card.status === "rejected" || funnel.status === "rejected") {
      issue = card.status === "rejected" ? card.reason : funnel.reason;
      continue;
    }
    const rendered = section(card.value, funnel.value, measurements, iso(Date.now()), "operator");
    if (!rendered.issue) return rendered.markdown;
    issue = new Error(`Could not reconcile the production Optloop aggregates (${rendered.issue}).`);
  }
  throw issue;
}

async function publishReport(path, report) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, report, { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } catch {
    await rm(temporary, { force: true }).catch(() => {});
    throw new Error("Could not publish the private Optloop report.");
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      report: { type: "string" },
      scorecard: { type: "string" },
      funnel: { type: "string" },
      measurements: { type: "string" },
      at: { type: "string" },
      source: { type: "string" },
      "fetch-production": { type: "boolean" },
      output: { type: "string" },
    },
  });
  const live = values["fetch-production"];
  if (
    !values.report ||
    (values.at !== undefined && !instant.safeParse(values.at).success) ||
    !["fixture", "operator"].includes(values.source) ||
    (live &&
      (values.source !== "operator" ||
        !values.output ||
        values.scorecard ||
        values.funnel ||
        values.at))
  ) {
    throw new Error(
      "Usage: node scripts/optloop-scorecard.mjs --report REPORT.md --source fixture|operator [--scorecard FILE] [--funnel FILE] [--measurements FILE] [--at UTC_TIMESTAMP] [--output FILE]\nFor a scheduled production report, use --source operator --fetch-production --output FILE with the operator credential in GDA_ADMIN_TOKEN.",
    );
  }
  const token = live ? process.env.GDA_ADMIN_TOKEN : null;
  if (live && !token) throw new Error("Production Optloop requires the operator credential.");
  const report = await readFile(values.report, "utf8").catch(() => {
    throw new Error("Could not read the Optloop report.");
  });
  const measurements = await readJson(values.measurements, "measurements", values.source);
  let markdown;
  if (live) {
    markdown = await productionSection(token, measurements);
  } else {
    const [scorecard, funnel] = await Promise.all([
      readJson(values.scorecard, "scorecard", values.source),
      readJson(values.funnel, "funnel", values.source),
    ]);
    markdown = section(
      scorecard,
      funnel,
      measurements,
      values.at ?? iso(Date.now()),
      values.source,
    ).markdown;
  }
  const rendered = `${report.trimEnd()}\n\n${markdown}\n`;
  if (values.output) await publishReport(values.output, rendered);
  else process.stdout.write(rendered);
}

main().catch((error) => {
  console.error(error.code ? "Invalid report arguments." : error.message);
  process.exitCode = 1;
});
