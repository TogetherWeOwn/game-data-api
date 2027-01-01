import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { load } from "cheerio/slim";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { billingConfig, stripeHttp, webhookProofId } from "../src/billing";
import worker from "../src/index";
import type { AccountLimiter } from "../src/limiter";
import { limiterStub } from "../src/routes";
import { BASE, createAccount, migrate } from "./helpers";

beforeAll(migrate);

function deployment(DEPLOY_ID: string, BILLING = "on") {
  const bindings = { ...env, DEPLOY_ID, BILLING };
  const ctx = createExecutionContext();
  return {
    fetch(path: string, init?: RequestInit) {
      return worker.fetch(new Request(BASE + path, init), bindings, ctx);
    },
    drain: () => waitOnExecutionContext(ctx),
    async prove() {
      await env.DB.prepare(
        "INSERT INTO billing_events (id, type, received_at) VALUES (?, 'webhook_proof', ?)",
      )
        .bind(await webhookProofId(billingConfig(bindings), DEPLOY_ID), new Date().toISOString())
        .run();
    },
  };
}

it("advertises self-serve Checkout on pricing only after this deployment is verified", async () => {
  const current = deployment("pricing.2");
  await deployment("pricing.1").prove();
  const stripe = vi.spyOn(stripeHttp, "fetch").mockImplementation(async () =>
    Response.json({
      livemode: false,
      unit_amount: 900,
      currency: "usd",
      recurring: { interval: "month" },
    }),
  );
  try {
    const path = "/pricing?upgrade=starter";
    const startup = await current.fetch(path);
    expect(startup.status).toBe(200);
    const startupPage = load(await startup.text());
    expect(startupPage("#plan-starter").attr("href")).toBe("/contact");
    expect(startupPage("#upgrade-from-free a").attr("href")).toBe("/contact");
    expect(stripe).not.toHaveBeenCalled();

    await current.prove();
    const verified = await current.fetch(path);
    expect(verified.status).toBe(200);
    const verifiedPage = load(await verified.text());
    expect(verifiedPage("#plan-starter").attr("href")).toBe("/dashboard?plan=starter#upgrade");
    expect(verifiedPage("#upgrade-from-free").text()).toContain(
      "pick a plan and pay with Stripe Checkout",
    );
    expect(stripe).toHaveBeenCalledTimes(2);
  } finally {
    stripe.mockRestore();
    await current.drain();
  }
});

it.each([
  ["/dashboard", 'button[data-checkout="starter"]'],
  ["/steam-winter-sale", 'a[href="/signup?plan=starter&source=steam-winter-sale-2026"]'],
])("shows the Starter Checkout control on %s only after proof", async (path, selector) => {
  const current = deployment(path);
  onTestFinished(current.drain);
  const startup = await current.fetch(path);
  expect(startup.status).toBe(200);
  expect(load(await startup.text())(selector)).toHaveLength(0);

  await current.prove();
  const verified = await current.fetch(path);
  expect(verified.status).toBe(200);
  expect(load(await verified.text())(selector)).toHaveLength(1);
});

it("advertises a Checkout action in usage only after this deployment is verified", async () => {
  const current = deployment("usage.1");
  onTestFinished(current.drain);
  const { key } = await createAccount({ monthlyQuota: 1 });
  const init = { headers: { Authorization: `Bearer ${key}` } };
  const data = await current.fetch("/v1/prices/steam?region=us&limit=1", init);
  expect(data.status).toBe(200);
  expect(data.headers.get("X-Quota-Remaining")).toBe("0");

  const startup = await current.fetch("/v1/usage", init);
  expect(startup.status).toBe(200);
  expect(await startup.json()).toMatchObject({
    upgrade: { nextPlan: "starter", action: "contact" },
  });

  await current.prove();
  const verified = await current.fetch("/v1/usage", init);
  expect(verified.status).toBe(200);
  expect(await verified.json()).toMatchObject({
    upgrade: { nextPlan: "starter", action: "checkout" },
  });
});

it("changes the Free rate limit's recovery link when this deployment is verified", async () => {
  const current = deployment("recovery.1");
  const { accountId, key } = await createAccount();
  const fixed = Math.floor(Date.now() / 60_000) * 60_000;
  await runInDurableObject(limiterStub(env, accountId), (limiter: AccountLimiter) => {
    limiter.clock = () => fixed;
  });
  const request = () =>
    current.fetch("/v1/prices/steam?region=us", { headers: { Authorization: `Bearer ${key}` } });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(fixed);
  try {
    for (let i = 0; i < 60; i++) expect((await request()).status).toBe(200);
    const startup = await request();
    expect(startup.status).toBe(429);
    expect(await startup.json()).toMatchObject({
      error: { code: "rate_limited", help: BASE + "/contact" },
    });

    await current.prove();
    const verified = await request();
    expect(verified.status).toBe(429);
    expect(await verified.json()).toMatchObject({
      error: { code: "rate_limited", help: BASE + "/dashboard?plan=starter" },
    });
  } finally {
    vi.useRealTimers();
    await current.drain();
  }
});

it("identifies the deploy attempt in health even with billing off", async () => {
  const current = deployment("off.2", "off");
  const response = await current.fetch("/v1/health");
  await current.drain();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    commit: "local",
    billing: { mode: "off", deploy: "off.2" },
  });
});
