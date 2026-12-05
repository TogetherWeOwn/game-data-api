import { z } from "zod";
import type { WorkerEnv } from "./env";
import { signupFunnel } from "./funnel";
import { json } from "./http";
import type { Route } from "./routes";
import { stripeRevenue } from "./scorecard-revenue";

const DAY_MS = 86_400_000;
const TARGET_MRR_USD_CENTS = 500_000;
const COST_KEY = "operator/scorecard-cost-v1.json";
const costAmount = z.object({
  usdCents: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  basis: z.enum(["billing_attribution", "provider_usage_estimate"]),
});
const costSnapshot = z.object({
  mode: z.enum(["test", "live"]),
  start: z.iso.datetime({ precision: 3 }),
  end: z.iso.datetime({ precision: 3 }),
  infrastructure: costAmount.nullable(),
  infrastructureSubtotal: costAmount.optional(),
  ai: costAmount.nullable(),
}).refine(({ infrastructure, infrastructureSubtotal }) => !infrastructure || !infrastructureSubtotal);

async function latestCost(env: WorkerEnv, now: number) {
  const unavailable = (reason: "missing" | "invalid" | "source_error") => ({ status: "unavailable" as const, reason, window: null });
  try {
    const object = await env.DATA.get(COST_KEY);
    if (!object) return unavailable("missing");
    if (object.size > 2_048) {
      await object.body.cancel();
      return unavailable("invalid");
    }
    const parsed = costSnapshot.safeParse(await object.json().catch(() => null));
    if (!parsed.success) return unavailable("invalid");
    const { mode, ...window } = parsed.data;
    const { start, end, infrastructure, infrastructureSubtotal, ai } = window;
    const endMs = Date.parse(end);
    if (mode !== env.KEY_ENV || Date.parse(start) >= endMs || endMs > now) return unavailable("invalid");
    if (!infrastructure && !infrastructureSubtotal && !ai) return unavailable("missing");
    return {
      status: infrastructure && ai ? "available" as const : "partial" as const,
      reason: null,
      window,
    };
  } catch {
    return unavailable("source_error");
  }
}

function costCoverage(cost: Awaited<ReturnType<typeof latestCost>>, mrr: number | null) {
  const window = cost.window;
  const monthlyCostUsdCents = window?.infrastructure && window.ai
    ? Math.round((window.infrastructure.usdCents + window.ai.usdCents) * 30 * DAY_MS / (Date.parse(window.end) - Date.parse(window.start)))
    : null;
  const costEstimate = Number.isSafeInteger(monthlyCostUsdCents) ? monthlyCostUsdCents : null;
  return {
    status: costEstimate !== null && mrr !== null ? "available" : "unavailable",
    basis: "30_day_cost_run_rate",
    monthlyCostUsdCents: costEstimate,
    grossMrrLessMonthlyCostUsdCents: costEstimate !== null && mrr !== null ? mrr - costEstimate : null,
  };
}

function weeklyConversion(funnel: Awaited<ReturnType<typeof signupFunnel>>, now: number) {
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const fromDay = new Date(today - 7 * DAY_MS).toISOString().slice(0, 10);
  const throughDay = new Date(today - DAY_MS).toISOString().slice(0, 10);
  const counts = { signupAttempts: 0, keysIssued: 0, firstCalls: 0, paidPlans: 0, activatedAndPaid: 0 };
  const stages = Object.keys(counts) as (keyof typeof counts)[];
  for (const day of funnel.data) {
    if (day.day < fromDay || day.day > throughDay) continue;
    for (const stage of stages) counts[stage] += day[stage];
  }
  const rate = (numerator: number, denominator: number) => denominator ? numerator / denominator : null;
  return {
    fromDay, throughDay, counts,
    keyIssuanceRate: rate(counts.keysIssued, counts.signupAttempts),
    activationRate: rate(counts.firstCalls, counts.keysIssued),
    paidConversionRate: rate(counts.paidPlans, counts.keysIssued),
  };
}

export const scorecardRoute: Route = {
  method: "GET",
  pattern: "/v1/admin/scorecard",
  auth: "admin",
  handler: async ({ env }) => {
    const now = Date.now();
    const [funnel, revenue, cost] = await Promise.all([signupFunnel(env.DB, now), stripeRevenue(env), latestCost(env, now)]);
    const mrr = revenue.totalMrrUsdCents;
    return json({
      asOf: new Date(now).toISOString(),
      mode: env.KEY_ENV,
      funnel: { ...funnel, week: weeklyConversion(funnel, now) },
      revenue,
      target: {
        monthlyUsdCents: TARGET_MRR_USD_CENTS,
        remainingUsdCents: mrr === null ? null : Math.max(0, TARGET_MRR_USD_CENTS - mrr),
      },
      cost,
      costCoverage: costCoverage(cost, mrr),
    });
  },
};
