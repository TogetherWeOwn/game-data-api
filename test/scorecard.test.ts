import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { stripeHttp } from "../src/billing";
import type { WorkerEnv } from "../src/env";
import worker from "../src/index";
import { ADMIN_TOKEN, admin, call, createAccount, migrate } from "./helpers";

const route = "/v1/admin/scorecard";
const costKey = "operator/scorecard-cost-v1.json";
const price = (plan: string) => `price_test_${plan}`;
const realFetch = stripeHttp.fetch;

function scorecard(overrides: Partial<WorkerEnv> = {}) {
  return worker.fetch(new Request(`https://game-data-api.test${route}`, {
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
  }), { ...env, STRIPE_PRICE_BUSINESS: price("business"), ...overrides }, createExecutionContext());
}

beforeAll(migrate);
afterEach(async () => {
  stripeHttp.fetch = realFetch;
  await env.DATA.delete(costKey);
});

function sub(name: string, id: string, cents: number, status = "active", interval = "month", quantity = 1) {
  return {
    id: `sub_${name}`, livemode: false, status, currency: "usd",
    customer: "cus_fixture", metadata: { email: "fixture@example.com" },
    items: { has_more: false, data: [{ quantity, price: {
      id, currency: "usd", unit_amount: cents, billing_scheme: "per_unit",
      recurring: { interval, interval_count: 1, usage_type: "licensed" },
    } }] },
  };
}

const page = (data: unknown[] = [], has_more = false) => Response.json({ object: "list", data, has_more });

it("reconciles Stripe fixtures and reports a weekly cohort and dated cost window", async () => {
  const { accountId } = await createAccount();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO signup_funnel_days (day, signup_attempts) VALUES (date('now', '-1 day'), 2), (date('now'), 9)"),
    env.DB.prepare("UPDATE accounts SET funnel_day = date('now', '-1 day'), funnel_activated = 1, funnel_paid = 1 WHERE id = ?").bind(accountId),
    env.DB.prepare(`INSERT INTO checkout_sessions (id, account_id, plan, price_id, created_at, completed_at)
      VALUES ('cs_fixture', ?, 'starter', 'price_retired', datetime('now'), datetime('now'))`).bind(accountId),
  ]);
  const start = "2024-12-01T00:00:00.000Z";
  const end = "2024-12-31T00:00:00.000Z";
  const infrastructure = { usdCents: 2_500, basis: "billing_attribution" };
  const ai = { usdCents: 1_000, basis: "provider_usage_estimate" };
  await env.DATA.put(costKey, JSON.stringify({ mode: "test", start, end, infrastructure, ai, contact: "fixture@example.com" }));
  const stripe = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const id = url.searchParams.get("price")!;
    expect(url.origin + url.pathname).toBe("https://api.stripe.com/v1/subscriptions");
    expect(url.searchParams.get("limit")).toBe("100");
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.redirect).toBe("manual");
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${env.STRIPE_SECRET_KEY}`);
    if (id === price("starter") && !url.searchParams.has("starting_after")) {
      return page([
        { ...sub("discounted", id, 2_900), discounts: ["di_fixture"] },
        { ...sub("scheduled", id, 2_900, "past_due"), cancel_at_period_end: true },
      ], true);
    }
    if (id === price("starter")) {
      expect(url.searchParams.get("starting_after")).toBe("sub_scheduled");
      return page([
        sub("churned", id, 2_900, "canceled"), sub("trial", id, 2_900, "trialing"),
        sub("unpaid", id, 2_900, "unpaid"),
        { ...sub("paused", id, 2_900), pause_collection: { behavior: "void" } },
      ]);
    }
    if (id === "price_retired") return page([sub("legacy", id, 1_900)]);
    if (id === price("pro")) return page([sub("annual", id, 118_800, "active", "year", 2)]);
    expect(id).toBe(price("business"));
    return page();
  });
  stripeHttp.fetch = stripe;

  const response = await scorecard();
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const serialized = await response.text();
  expect(serialized).not.toMatch(/fixture|price_test|price_retired|discounted/);
  expect(serialized).not.toContain(accountId);
  const readout = JSON.parse(serialized);
  const funnel = await (await admin("/v1/admin/funnel")).json<{ data: unknown }>();
  expect(readout.funnel.data).toEqual(funnel.data);
  expect(readout).toMatchObject({
    mode: "test",
    funnel: { week: {
      counts: { signupAttempts: 2, keysIssued: 1, firstCalls: 1, paidPlans: 1, activatedAndPaid: 1 },
      keyIssuanceRate: 0.5, activationRate: 1, paidConversionRate: 1,
    } },
    revenue: {
      status: "available", basis: "gross_list", totalMrrUsdCents: 27_500,
      byPlan: [
        { plan: "starter", mrrUsdCents: 7_700 }, { plan: "pro", mrrUsdCents: 19_800 }, { plan: "business", mrrUsdCents: 0 },
      ],
    },
    target: { monthlyUsdCents: 500_000, remainingUsdCents: 472_500 },
    cost: { status: "available", window: { start, end, infrastructure, ai } },
    costCoverage: { status: "available", monthlyCostUsdCents: 3_500, grossMrrLessMonthlyCostUsdCents: 24_000 },
  });
  expect(stripe).toHaveBeenCalledTimes(5);
});

it("requires the existing operator token before reading Stripe", async () => {
  const { key } = await createAccount();
  const stripe = vi.fn<typeof fetch>(async () => page());
  stripeHttp.fetch = stripe;
  expect((await call(route)).status).toBe(401);
  expect((await call(route, { key })).status).toBe(401);
  expect((await scorecard({ ADMIN_TOKEN_SHA256: undefined })).status).toBe(404);
  expect(stripe).not.toHaveBeenCalled();
});

it.each(["wrong mode", "redirect", "failed page", "repeated page", "truncated items", "non-USD"])("marks the whole Stripe total unavailable for %s", async (failure) => {
  stripeHttp.fetch = async (input) => {
    const url = new URL(String(input));
    const id = url.searchParams.get("price")!;
    if (id !== price("starter")) return page();
    const subscription = sub("failure", id, 2_900);
    switch (failure) {
      case "wrong mode": return page([{ ...subscription, livemode: true }]);
      case "redirect": return Response.redirect("https://redirect.invalid/");
      case "repeated page": return page([subscription], true);
      case "truncated items": return page([{ ...subscription, items: { ...subscription.items, has_more: true } }]);
      case "non-USD": return page([{ ...subscription, currency: "eur" }]);
      default: return url.searchParams.has("starting_after") ? new Response(null, { status: 429 }) : page([subscription], true);
    }
  };
  expect(await (await scorecard()).json()).toMatchObject({
    revenue: { status: "unavailable", reason: "source_incomplete", totalMrrUsdCents: null, byPlan: null },
    target: { monthlyUsdCents: 500_000, remainingUsdCents: null },
    cost: { status: "unavailable", reason: "missing", window: null },
    costCoverage: { status: "unavailable", grossMrrLessMonthlyCostUsdCents: null },
  });
});

it("distinguishes confirmed zero revenue from missing or partial cost", async () => {
  stripeHttp.fetch = async () => page();
  const window = {
    mode: "test", start: "2024-12-01T00:00:00.000Z", end: "2024-12-08T00:00:00.000Z",
    infrastructure: { usdCents: 0, basis: "billing_attribution" }, ai: null,
  };
  await env.DATA.put(costKey, JSON.stringify(window));
  expect(await (await scorecard()).json()).toMatchObject({
    revenue: { status: "available", totalMrrUsdCents: 0 },
    target: { remainingUsdCents: 500_000 },
    cost: { status: "partial", window: { infrastructure: { usdCents: 0 }, ai: null } },
    costCoverage: { status: "unavailable", monthlyCostUsdCents: null },
  });
  await env.DATA.put(costKey, JSON.stringify({ ...window, mode: "live" }));
  const noStripe = await scorecard({ STRIPE_SECRET_KEY: undefined });
  expect(await noStripe.json()).toMatchObject({
    revenue: { status: "unavailable", reason: "configuration_missing", totalMrrUsdCents: null },
    cost: { status: "unavailable", reason: "invalid", window: null },
  });
});

it("reports an infrastructure subtotal without treating it as complete cost", async () => {
  stripeHttp.fetch = async () => page();
  const window = {
    start: "2024-12-01T00:00:00.000Z", end: "2024-12-08T00:00:00.000Z",
    infrastructure: null,
    infrastructureSubtotal: { usdCents: 500, basis: "billing_attribution" },
    ai: { usdCents: 100, basis: "provider_usage_estimate" },
  };
  await env.DATA.put(costKey, JSON.stringify({ mode: "test", ...window }));
  expect(await (await scorecard()).json()).toMatchObject({
    cost: { status: "partial", window },
    costCoverage: { status: "unavailable", monthlyCostUsdCents: null, grossMrrLessMonthlyCostUsdCents: null },
  });

  await env.DATA.put(costKey, JSON.stringify({ mode: "test", ...window, infrastructure: window.infrastructureSubtotal }));
  expect(await (await scorecard()).json()).toMatchObject({
    cost: { status: "unavailable", reason: "invalid", window: null },
  });
});
