import { env } from "cloudflare:workers";
import proofScript from "../scripts/ci-stripe-proof.sh?raw";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  accessFor,
  billingChangeFor,
  billingConfig,
  checkoutEnabled,
  stripeMode,
  fetchSubscription,
  parseSignatureHeader,
  stripeHttp,
  checkoutPresentation,
  createCheckoutSession,
  planForPrice,
  verifyStripeSignature,
  webhookProofId,
  type BillingConfig,
} from "../src/billing";
import { admin, call, createAccount, migrate } from "./helpers";

beforeAll(migrate);

const SECRET = "whsec_test_only_secret";

async function sign(
  payload: string,
  secret = SECRET,
  timestamp = Math.floor(Date.now() / 1000),
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestamp}.${payload}`),
  );
  return `t=${timestamp},v1=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function sendEvent(event: Record<string, unknown>, signature?: string) {
  const payload = JSON.stringify(event);
  return call("/v1/billing/webhook", {
    method: "POST",
    body: payload,
    headers: { "Stripe-Signature": signature ?? (await sign(payload)) },
  });
}

const config: BillingConfig = {
  secretKey: "sk_test_abc123",
  webhookSecret: SECRET,
  prices: { starter: "price_s", pro: "price_p" },
};

describe("Stripe mode guard", () => {
  it("accepts only keys of the environment's one mode", () => {
    expect(stripeMode({ secretKey: "sk_test_abc" })).toBe("test");
    expect(stripeMode({ secretKey: "rk_test_abc", mode: "test" })).toBe("test");
    for (const key of ["sk_live_abc", "rk_live_abc", "pk_test_abc", "", undefined])
      expect(stripeMode({ secretKey: key })).toBeNull();
    expect(stripeMode({ secretKey: "sk_live_abc", mode: "live" })).toBe("live");
    expect(stripeMode({ secretKey: "rk_live_abc", mode: "live" })).toBe("live");
    expect(stripeMode({ secretKey: "sk_test_abc", mode: "live" })).toBeNull();
    expect(stripeMode({ secretKey: "pk_live_abc", mode: "live" })).toBeNull();
    expect(checkoutEnabled({ ...config, secretKey: "sk_live_abc" })).toBe(false);
    expect(checkoutEnabled({ ...config, secretKey: "sk_live_abc", mode: "live" })).toBe(true);
    expect(checkoutEnabled({ ...config, webhookSecret: undefined })).toBe(false);
    expect(checkoutEnabled({ ...config, secretKey: undefined })).toBe(false);
    expect(checkoutEnabled(config)).toBe(true);
  });

  it("closes new Checkout unless the deploy says BILLING=on, but keeps settling what was sold", () => {
    expect(checkoutEnabled(billingConfig(env))).toBe(true);
    for (const BILLING of ["off", undefined, "yes"]) {
      const off = billingConfig({ ...env, BILLING });
      expect(checkoutEnabled(off)).toBe(false);
      expect(off).toMatchObject({
        webhookSecret: env.STRIPE_WEBHOOK_SECRET,
        secretKey: env.STRIPE_SECRET_KEY,
        checkout: false,
      });
    }
  });
});

describe("webhook signatures", () => {
  it("verifies v1 signatures within the tolerance and rejects everything else", async () => {
    const payload = '{"id":"evt_1"}';
    const now = 1_800_000_000;
    expect(
      await verifyStripeSignature(payload, await sign(payload, SECRET, now), SECRET, now),
    ).toBe(true);
    expect(
      await verifyStripeSignature(
        payload,
        `${await sign(payload, SECRET, now)},v1=deadbeef`,
        SECRET,
        now,
      ),
    ).toBe(true);
    expect(
      await verifyStripeSignature(payload, await sign(payload, SECRET, now - 301), SECRET, now),
    ).toBe(false);
    expect(
      await verifyStripeSignature(payload, await sign(payload, "whsec_other", now), SECRET, now),
    ).toBe(false);
    expect(
      await verifyStripeSignature(payload + " ", await sign(payload, SECRET, now), SECRET, now),
    ).toBe(false);
    expect(await verifyStripeSignature(payload, null, SECRET, now)).toBe(false);
    expect(await verifyStripeSignature(payload, "t=abc,v1=00", SECRET, now)).toBe(false);
    expect(await verifyStripeSignature(payload, `t=${now}`, SECRET, now)).toBe(false);
  });
});

describe("billing changes", () => {
  const event = (type: string, object: Record<string, unknown>) => ({
    id: "evt",
    type,
    livemode: false,
    created: 1,
    data: { object },
  });
  const paidSession = {
    id: "cs_1",
    mode: "subscription",
    payment_status: "paid",
    customer: "cus_1",
    subscription: "sub_1",
  };

  it("links only paid subscription Checkout sessions", () => {
    expect(billingChangeFor(config, event("checkout.session.completed", paidSession))).toEqual({
      kind: "link",
      sessionId: "cs_1",
      customerId: "cus_1",
      subscriptionId: "sub_1",
    });
    expect(
      billingChangeFor(config, event("checkout.session.async_payment_succeeded", paidSession)),
    ).toMatchObject({ kind: "link" });
    expect(
      billingChangeFor(
        config,
        event("checkout.session.completed", {
          ...paidSession,
          payment_status: "no_payment_required",
        }),
      ),
    ).toMatchObject({ kind: "link" });
    for (const broken of [
      { payment_status: "unpaid" },
      { mode: "payment" },
      { subscription: null },
      { customer: null },
      { id: 5 },
    ]) {
      expect(
        billingChangeFor(
          config,
          event("checkout.session.completed", { ...paidSession, ...broken }),
        ),
      ).toEqual({ kind: "ignore" });
    }
  });

  it("releases sessions that will never be paid, canceling a subscription only for a failed payment", () => {
    expect(
      billingChangeFor(config, event("checkout.session.async_payment_failed", paidSession)),
    ).toEqual({ kind: "unpaid", sessionId: "cs_1", subscriptionId: "sub_1" });
    expect(
      billingChangeFor(
        config,
        event("checkout.session.expired", { id: "cs_1", subscription: "sub_1" }),
      ),
    ).toEqual({ kind: "unpaid", sessionId: "cs_1", subscriptionId: null });
    expect(billingChangeFor(config, event("checkout.session.expired", { id: 5 }))).toEqual({
      kind: "ignore",
    });
  });

  it("maps any subscription event to a re-read of that subscription", () => {
    expect(
      billingChangeFor(
        config,
        event("customer.subscription.updated", { id: "sub_1", status: "active" }),
      ),
    ).toEqual({ kind: "plan", subscriptionId: "sub_1" });
    expect(
      billingChangeFor(config, event("customer.subscription.deleted", { id: "sub_1" })),
    ).toEqual({ kind: "plan", subscriptionId: "sub_1" });
    expect(
      billingChangeFor(config, event("customer.subscription.updated", { status: "active" })),
    ).toEqual({ kind: "ignore" });
    expect(billingChangeFor(config, event("invoice.paid", {}))).toEqual({ kind: "ignore" });
    expect(
      billingChangeFor(config, event("invoice.paid", { id: "in_1", subscription: "sub_1" })),
    ).toEqual({ kind: "plan", subscriptionId: "sub_1" });
    expect(
      billingChangeFor(
        config,
        event("invoice.paid", {
          id: "in_1",
          parent: { subscription_details: { subscription: "sub_1" } },
        }),
      ),
    ).toEqual({ kind: "plan", subscriptionId: "sub_1" });
  });

  it("derives access from the subscription's current state", () => {
    const sub = (status: string, priceId: string | null = "price_s") => ({
      id: "sub_1",
      customer: "cus_1",
      status,
      priceId,
      itemId: "si_1",
    });
    expect(accessFor(config, sub("active"))).toEqual({ plan: "starter", ended: false });
    expect(accessFor(config, sub("trialing", "price_p"))).toEqual({ plan: "pro", ended: false });
    expect(accessFor(config, sub("past_due"))).toEqual({ plan: "starter", ended: false });
    for (const ended of ["canceled", "incomplete_expired"])
      expect(accessFor(config, sub(ended))).toEqual({ plan: "free", ended: true });
    expect(accessFor(config, sub("unpaid"))).toEqual({ plan: "free", ended: false });
    expect(accessFor(config, sub("incomplete"))).toBeNull();
    expect(accessFor(config, sub("active", "price_unknown"))).toBeNull();
    expect(accessFor(config, sub("active", null))).toBeNull();
    expect(planForPrice(config, "price_p")).toBe("pro");
    expect(planForPrice(config, "")).toBeNull();
  });

  it("reads subscriptions from Stripe in test mode only", async () => {
    const ok = (async () =>
      Response.json({
        id: "sub_1",
        customer: "cus_1",
        status: "active",
        livemode: false,
        items: { data: [{ id: "si_1", price: { id: "price_s" } }] },
      })) as unknown as typeof fetch;
    expect(await fetchSubscription(config, "sub_1", ok)).toEqual({
      id: "sub_1",
      customer: "cus_1",
      status: "active",
      priceId: "price_s",
      itemId: "si_1",
      latestInvoice: null,
    });
    const bare = (async () =>
      Response.json({
        customer: "cus_1",
        status: "active",
        livemode: false,
      })) as unknown as typeof fetch;
    expect((await fetchSubscription(config, "sub_1", bare)).priceId).toBeNull();
    await expect(
      fetchSubscription({ ...config, secretKey: undefined }, "sub_1", ok),
    ).rejects.toMatchObject({ code: "billing_unavailable" });
    await expect(fetchSubscription(config, "sub_../x", ok)).rejects.toMatchObject({
      code: "billing_unavailable",
    });
    await expect(
      fetchSubscription({ ...config, secretKey: "sk_live_x" }, "sub_1", ok),
    ).rejects.toMatchObject({ code: "billing_unavailable" });
    const live = (async () =>
      Response.json({
        customer: "cus_1",
        status: "active",
        livemode: true,
      })) as unknown as typeof fetch;
    await expect(fetchSubscription(config, "sub_1", live)).rejects.toMatchObject({
      code: "billing_upstream_error",
    });
    const down = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    await expect(fetchSubscription(config, "sub_1", down)).rejects.toMatchObject({
      code: "billing_upstream_error",
    });
    const unreachable = (async () => {
      throw new TypeError("network");
    }) as unknown as typeof fetch;
    await expect(fetchSubscription(config, "sub_1", unreachable)).rejects.toMatchObject({
      status: 502,
      code: "billing_upstream_error",
    });
    const garbage = (async () =>
      new Response("<html>", { status: 200 })) as unknown as typeof fetch;
    await expect(fetchSubscription(config, "sub_1", garbage)).rejects.toMatchObject({
      status: 502,
    });
  });

  it("parses signature headers strictly", () => {
    const v1 = "a".repeat(64);
    expect(parseSignatureHeader(`t=123,v1=${v1}`)).toEqual({ timestamp: "123", signatures: [v1] });
    expect(parseSignatureHeader(`t=123,v1=${v1},v0=zz`)).toEqual({
      timestamp: "123",
      signatures: [v1],
    });
    for (const bad of [
      null,
      "",
      "t=123",
      `v1=${v1}`,
      "t=1,v1=short",
      `t=x,v1=${v1}`,
      "t=1,v1=" + "a".repeat(2000),
    ]) {
      expect(parseSignatureHeader(bad)).toBeNull();
    }
  });
});

describe("checkout", () => {
  function fakeStripe() {
    const requests: { url: string; body: string; headers: Headers }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      requests.push({ url, body: String(init.body), headers: new Headers(init.headers) });
      if (url.endsWith("/customers")) return Response.json({ id: "cus_123", livemode: false });
      return Response.json({
        id: "cs_test_1",
        url: "https://checkout.stripe.com/c/pay/cs_test_1",
        livemode: false,
      });
    }) as typeof fetch;
    return { requests, fetcher };
  }
  const input = {
    accountId: "acct_aaaaaaaaaaaaaaaa",
    stripeCustomerId: null,
    email: "a@b.co",
    plan: "pro",
    successUrl: "https://example.com/ok",
    cancelUrl: "https://example.com/no",
  };

  it("creates a customer and a subscription session tagged with the account and plan", async () => {
    const { requests, fetcher } = fakeStripe();
    const session = await createCheckoutSession(config, input, fetcher);
    expect(session).toEqual({
      url: "https://checkout.stripe.com/c/pay/cs_test_1",
      sessionId: "cs_test_1",
      customerId: "cus_123",
      plan: "pro",
      priceId: "price_p",
      expiresAt: null,
    });
    expect(requests).toHaveLength(2);
    expect(requests[0].headers.get("Authorization")).toBe("Bearer sk_test_abc123");
    expect(requests[0].headers.get("Idempotency-Key")).toBe("customer-acct_aaaaaaaaaaaaaaaa");
    const form = new URLSearchParams(requests[1].body);
    expect(form.get("mode")).toBe("subscription");
    expect(form.get("line_items[0][price]")).toBe("price_p");
    expect(form.get("client_reference_id")).toBe("acct_aaaaaaaaaaaaaaaa");
    expect(form.get("metadata[plan]")).toBe("pro");
  });

  it("sends no tax or address fields, so the Terms and /pricing statement that Checkout collects no sales tax or VAT stays true", async () => {
    const { requests, fetcher } = fakeStripe();
    await createCheckoutSession(config, input, fetcher);
    for (const request of requests) {
      expect(
        [...new URLSearchParams(request.body).keys()].filter((key) =>
          /tax|billing_address|customer_update/i.test(key),
        ),
      ).toEqual([]);
    }
  });

  it("names the plan and quota at Checkout and keeps the Price's currency", async () => {
    for (const [plan, name, quota] of [
      ["starter", "Starter", "250,000"],
      ["pro", "Pro", "2,000,000"],
      ["business", "Business", "10,000,000"],
    ] as const) {
      const { requests, fetcher } = fakeStripe();
      await createCheckoutSession(
        { ...config, prices: { starter: "price_s", pro: "price_p", business: "price_b" } },
        { ...input, plan, stripeCustomerId: "cus_9" },
        fetcher,
      );
      const form = new URLSearchParams(requests[0].body);
      expect(form.get("adaptive_pricing[enabled]")).toBe("false");
      expect(form.get("custom_text[submit][message]")).toContain(
        `Game Data API ${name} plan: ${quota} requests a month`,
      );
    }
  });

  it("keeps the CI proof session's plan text in step with the Worker's", () => {
    const message = checkoutPresentation("starter")["custom_text[submit][message]"];
    expect(proofScript).toContain(`custom_text[submit][message]=${message}`);
  });

  it("reuses an existing customer", async () => {
    const { requests, fetcher } = fakeStripe();
    await createCheckoutSession(config, { ...input, stripeCustomerId: "cus_9" }, fetcher);
    expect(requests).toHaveLength(1);
    expect(new URLSearchParams(requests[0].body).get("customer")).toBe("cus_9");
  });

  it("sets a deadline on Stripe POSTs and reports upstream failures as 502", async () => {
    const checkout = { ...input, stripeCustomerId: "cus_9" };
    let signal: AbortSignal | null | undefined;
    const unavailable: typeof fetch = async (_url, init) => {
      signal = init?.signal;
      throw new DOMException("request timed out", "TimeoutError");
    };
    const htmlError: typeof fetch = async () => new Response("Bad gateway", { status: 503 });
    const malformed: typeof fetch = async () => new Response("Not JSON");
    for (const fetcher of [unavailable, htmlError, malformed]) {
      await expect(createCheckoutSession(config, checkout, fetcher)).rejects.toMatchObject({
        status: 502,
        code: "billing_upstream_error",
      });
    }
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it("refuses live keys, unknown or unpriced plans, non-https URLs, upstream errors and live objects", async () => {
    const { fetcher } = fakeStripe();
    await expect(
      createCheckoutSession({ ...config, secretKey: "sk_live_x" }, input, fetcher),
    ).rejects.toMatchObject({ code: "billing_unavailable" });
    await expect(
      createCheckoutSession(config, { ...input, plan: "internal" }, fetcher),
    ).rejects.toMatchObject({ code: "invalid_plan" });
    await expect(
      createCheckoutSession(config, { ...input, plan: "business" }, fetcher),
    ).rejects.toMatchObject({ code: "billing_unavailable" });
    await expect(
      createCheckoutSession(config, { ...input, successUrl: "http://example.com" }, fetcher),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      createCheckoutSession(config, { ...input, cancelUrl: "not a url" }, fetcher),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      createCheckoutSession(config, { ...input, cancelUrl: 5 }, fetcher),
    ).rejects.toMatchObject({ code: "invalid_request" });
    const failing = (async () =>
      Response.json({ error: {} }, { status: 400 })) as unknown as typeof fetch;
    await expect(createCheckoutSession(config, input, failing)).rejects.toMatchObject({
      code: "billing_upstream_error",
    });
    const live = (async () =>
      Response.json({ id: "cus_1", livemode: true })) as unknown as typeof fetch;
    await expect(createCheckoutSession(config, input, live)).rejects.toMatchObject({
      code: "billing_unavailable",
    });
  });

  it("returns 503 billing_unavailable from the API when no Stripe key is configured", async () => {
    const account = await createAccount();
    const worker = (await import("../src/index")).default;
    const { createExecutionContext } = await import("cloudflare:test");
    const response = await worker.fetch(
      new Request("https://game-data-api.test/v1/billing/checkout", {
        method: "POST",
        body: JSON.stringify({ plan: "pro" }),
        headers: { Authorization: `Bearer ${account.key}` },
      }),
      { ...env, STRIPE_SECRET_KEY: undefined },
      createExecutionContext(),
    );
    expect(response.status).toBe(503);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      "billing_unavailable",
    );
  });
});

describe("POST /v1/billing/webhook", () => {
  let created = 1_800_000_000;
  const subscriptions = new Map<
    string,
    { customer: string; status: string; price: string; invoice?: string }
  >();
  const invoices = new Map<string, string>();
  const invoiceCollections = new Map<string, number>();
  /** Each invoice's lines: price and amount (negative for a credit). Past the first, Stripe pages them. */
  const invoiceLines = new Map<
    string,
    { price: string; amount: number; item?: string; credit?: number; legacy?: boolean }[]
  >();
  const itemFor = (subscription: string) => `si_${subscription.slice(4)}`;
  const invoiceOwner = (invoice: string) =>
    [...subscriptions].find(([, sub]) => sub.invoice === invoice);
  const invoiceLineData = (invoice: string) => {
    const subscription = invoiceOwner(invoice)?.[0] ?? "";
    return (invoiceLines.get(invoice) ?? []).map(
      ({ price, amount, item = itemFor(subscription), credit = 0, legacy }, i) => ({
        id: `il_${i}`,
        amount,
        livemode: false,
        ...(legacy
          ? {
              price: { id: price },
              subscription_item: item,
              discount_amounts: [{ amount: credit }],
            }
          : {
              pricing: { price_details: { price } },
              parent: {
                type: "subscription_item_details",
                subscription_item_details: { subscription_item: item, subscription },
              },
              pretax_credit_amounts: [{ amount: credit }],
            }),
      }),
    );
  };
  const stripeSessions = new Map<
    string,
    { subscription: string; customer: string; invoice?: string }
  >();
  const realFetch = stripeHttp.fetch;
  beforeAll(() => {
    stripeHttp.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const linePage =
        /\/invoices\/(in_[A-Za-z0-9]+)\/lines\?limit=100&starting_after=([^&]+)$/.exec(url);
      if (linePage) {
        const all = invoiceLineData(linePage[1]);
        const from = all.findIndex((line) => line.id === linePage[2]) + 1;
        return Response.json({ object: "list", has_more: false, data: all.slice(from) });
      }
      const invoice = /\/invoices\/(in_[A-Za-z0-9]+)(\/void)?$/.exec(url);
      if (invoice) {
        const status = invoices.get(invoice[1]);
        if (!status) return Response.json({ error: {} }, { status: 404 });
        if (invoice[2]) {
          if (status !== "open")
            return Response.json(
              { error: { message: "Invoice can't be voided" } },
              { status: 400 },
            );
          invoices.set(invoice[1], "void");
        }
        const all = invoiceLineData(invoice[1]);
        const lines = { object: "list", has_more: all.length > 1, data: all.slice(0, 1) };
        const collected =
          invoiceCollections.get(invoice[1]) ??
          Math.max(
            0,
            all.reduce((sum, line) => sum + line.amount, 0),
          );
        return Response.json({
          id: invoice[1],
          object: "invoice",
          livemode: false,
          status: invoices.get(invoice[1]),
          lines,
          customer: invoiceOwner(invoice[1])?.[1].customer,
          amount_due: collected,
          amount_paid: collected,
          amount_remaining: 0,
        });
      }
      const checkout = /\/checkout\/sessions\/([^/]+)$/.exec(url);
      if (checkout) {
        const made = stripeSessions.get(decodeURIComponent(checkout[1]));
        if (!made) return Response.json({ error: {} }, { status: 404 });
        return Response.json({
          id: checkout[1],
          status: "complete",
          url: null,
          livemode: false,
          subscription: made.subscription,
          customer: made.customer,
          invoice: made.invoice ?? null,
          metadata: {},
        });
      }
      const id = url.split("/").pop() as string;
      const sub = subscriptions.get(id);
      if (!sub)
        return Response.json({ error: { message: "No such subscription" } }, { status: 404 });
      if (init?.method === "DELETE") sub.status = "canceled";
      return Response.json({
        id,
        object: "subscription",
        livemode: false,
        customer: sub.customer,
        status: sub.status,
        latest_invoice: sub.invoice ?? null,
        items: { data: [{ id: itemFor(id), price: { id: sub.price } }] },
      });
    };
  });
  afterAll(() => {
    stripeHttp.fetch = realFetch;
  });

  const evt = (
    type: string,
    object: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ) => ({
    id: `evt_${crypto.randomUUID()}`,
    type,
    livemode: false,
    created: created++,
    data: { object },
    ...extra,
  });
  async function account(
    accountId: string,
  ): Promise<{ plan: string; billing: { customerLinked: boolean; subscriptionActive: boolean } }> {
    return (
      (await (await admin(`/v1/admin/accounts/${accountId}`)).json()) as {
        account: {
          plan: string;
          billing: { customerLinked: boolean; subscriptionActive: boolean };
        };
      }
    ).account;
  }
  async function session(accountId: string, sessionPlan = "pro") {
    const id = `cs_test_${crypto.randomUUID().slice(0, 12)}`;
    await env.DB.prepare(
      "INSERT INTO checkout_sessions (id, account_id, plan, price_id, created_at) VALUES (?, ?, ?, ?, ?)",
    )
      .bind(id, accountId, sessionPlan, `price_test_${sessionPlan}`, new Date().toISOString())
      .run();
    return id;
  }
  function stripeSub(status = "active", price = "price_test_pro") {
    const ids = {
      customer: `cus_${crypto.randomUUID().slice(0, 8)}`,
      subscription: `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
    };
    subscriptions.set(ids.subscription, { customer: ids.customer, status, price });
    return ids;
  }
  const proveWebhook = async () =>
    env.DB.prepare(
      "INSERT OR IGNORE INTO billing_events (id, type, received_at) VALUES (?, 'webhook_proof', ?)",
    )
      .bind(
        await webhookProofId(billingConfig(env), env.DEPLOY_ID ?? env.BUILD_COMMIT),
        new Date().toISOString(),
      )
      .run();
  const checkoutError = async (key: string) => {
    const response = await call("/v1/billing/checkout", {
      key,
      method: "POST",
      body: JSON.stringify({
        plan: "pro",
        successUrl: "https://example.com/ok",
        cancelUrl: "https://example.com/no",
      }),
    });
    return ((await response.json()) as { error?: { code: string } }).error?.code;
  };
  function payFor(subscription: string, price: string) {
    const invoice = `in_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    invoices.set(invoice, "paid");
    invoiceLines.set(invoice, [{ price, amount: 9_900 }]);
    subscriptions.set(subscription, {
      ...subscriptions.get(subscription)!,
      status: "active",
      price,
      invoice,
    });
  }
  const completed = (
    sessionId: string,
    customer: string,
    subscription: string,
    payment_status = "paid",
  ) =>
    evt("checkout.session.completed", {
      id: sessionId,
      mode: "subscription",
      payment_status,
      customer,
      subscription,
    });
  const subEvent = (type: string, subscription: string) =>
    evt(type, { id: subscription, object: "subscription" });
  const paymentFailed = (sessionId: string, ids: { customer: string; subscription: string }) => {
    const sub = subscriptions.get(ids.subscription)!;
    if (!sub.invoice) {
      sub.invoice = `in_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
      invoices.set(sub.invoice, "open");
    }
    stripeSessions.set(sessionId, {
      customer: ids.customer,
      subscription: ids.subscription,
      invoice: sub.invoice,
    });
    return evt("checkout.session.async_payment_failed", {
      id: sessionId,
      mode: "subscription",
      payment_status: "unpaid",
      ...ids,
    });
  };

  it("rejects missing or malformed signatures before reading the body, and bad payloads", async () => {
    const unsigned = await call("/v1/billing/webhook", { method: "POST", body: "x".repeat(10) });
    expect(unsigned.status).toBe(400);
    expect((await sendEvent({ id: "evt_bad" }, `t=1,v1=${"0".repeat(64)}`)).status).toBe(400);
    const notJson = "not json";
    expect(
      (
        await call("/v1/billing/webhook", {
          method: "POST",
          body: notJson,
          headers: { "Stripe-Signature": await sign(notJson) },
        })
      ).status,
    ).toBe(400);
    expect((await sendEvent({ id: 5, type: "x", created: 1, data: { object: {} } })).status).toBe(
      400,
    );
    expect((await sendEvent({ id: "evt_x", type: "x", data: { object: {} } })).status).toBe(400);
    expect(
      (await sendEvent({ id: "evt_x", type: "x", created: 1, data: { object: null } })).status,
    ).toBe(400);
  });

  it("rejects oversized payloads with 413 while streaming", async () => {
    const big = "x".repeat(300 * 1024);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big));
        controller.close();
      },
    });
    const response = await call("/v1/billing/webhook", {
      method: "POST",
      body: stream,
      headers: { "Stripe-Signature": await sign("{}") },
      duplex: "half",
    } as RequestInit);
    expect(response.status).toBe(413);
  });

  it("acknowledges but never applies live-mode events", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub();
    const response = await sendEvent({
      ...completed(await session(created.accountId), customer, subscription),
      livemode: true,
    });
    expect(await response.json()).toEqual({
      received: true,
      applied: false,
      reason: "live_mode_disabled",
    });
    expect((await account(created.accountId)).plan).toBe("free");
  });

  it("upgrades on a paid session we created, applies each event once, follows plan changes and downgrades on cancel", async () => {
    const created = await createAccount({ requestsPerMinute: null });
    const { customer, subscription } = stripeSub("active", "price_test_pro");
    const done = completed(await session(created.accountId, "pro"), customer, subscription);
    expect(await (await sendEvent(done)).json()).toEqual({ received: true, applied: true });
    expect(await (await sendEvent(done)).json()).toEqual({
      received: true,
      applied: false,
      reason: "duplicate",
    });
    expect(await account(created.accountId)).toMatchObject({
      plan: "pro",
      billing: { customerLinked: true, subscriptionActive: true },
    });
    const usage = (await (await call("/v1/usage", { key: created.key })).json()) as {
      quota: { limit: number };
    };
    expect(usage.quota.limit).toBe(2_000_000);

    subscriptions.set(subscription, { customer, status: "active", price: "price_test_starter" });
    expect(
      await (await sendEvent(subEvent("customer.subscription.updated", subscription))).json(),
    ).toEqual({ received: true, applied: true });
    expect((await account(created.accountId)).plan).toBe("starter");

    subscriptions.set(subscription, { customer, status: "canceled", price: "price_test_starter" });
    expect(
      await (await sendEvent(subEvent("customer.subscription.deleted", subscription))).json(),
    ).toEqual({ received: true, applied: true });
    expect(await account(created.accountId)).toMatchObject({
      plan: "free",
      billing: { subscriptionActive: false },
    });
  });

  it("a cancellation delivered before the Checkout event leaves no paid access", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_pro");
    const sessionId = await session(created.accountId, "pro");
    subscriptions.set(subscription, { customer, status: "canceled", price: "price_test_pro" });
    expect(
      await (await sendEvent(subEvent("customer.subscription.deleted", subscription))).json(),
    ).toEqual({ received: true, applied: false, reason: "not_current_subscription" });
    expect(await (await sendEvent(completed(sessionId, customer, subscription))).json()).toEqual({
      received: true,
      applied: false,
      reason: "subscription_not_active",
    });
    expect((await account(created.accountId)).plan).toBe("free");
  });

  it("an old update delivered after a newer change applies the current state, not the stale payload", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_pro");
    await sendEvent(completed(await session(created.accountId, "pro"), customer, subscription));
    const stale = evt("customer.subscription.updated", {
      id: subscription,
      status: "active",
      items: { data: [{ price: { id: "price_test_starter" } }] },
    });
    expect(await (await sendEvent(stale)).json()).toEqual({ received: true, applied: true });
    expect((await account(created.accountId)).plan).toBe("pro");
  });

  it("waits for payment: an unpaid completion is ignored and async success applies", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_starter");
    const sessionId = await session(created.accountId, "starter");
    expect(
      await (await sendEvent(completed(sessionId, customer, subscription, "unpaid"))).json(),
    ).toEqual({ received: true, applied: false });
    expect((await account(created.accountId)).plan).toBe("free");
    const succeeded = evt("checkout.session.async_payment_succeeded", {
      id: sessionId,
      mode: "subscription",
      payment_status: "paid",
      customer,
      subscription,
    });
    expect(await (await sendEvent(succeeded)).json()).toEqual({ received: true, applied: true });
    expect((await account(created.accountId)).plan).toBe("starter");
  });

  it("a failed delayed payment cancels the unpaid subscription and frees the account for a new Checkout", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("past_due", "price_test_starter");
    const sessionId = await session(created.accountId, "starter");
    expect(
      await (await sendEvent(completed(sessionId, customer, subscription, "unpaid"))).json(),
    ).toEqual({ received: true, applied: false });
    const failed = paymentFailed(sessionId, { customer, subscription });
    expect(await (await sendEvent(failed)).json()).toEqual({ received: true, applied: true });
    expect(subscriptions.get(subscription)?.status).toBe("canceled");
    expect(
      await env.DB.prepare("SELECT expires_at FROM checkout_sessions WHERE id = ?")
        .bind(sessionId)
        .first("expires_at"),
    ).toBe(0);
    expect(await (await sendEvent(failed)).json()).toEqual({
      received: true,
      applied: false,
      reason: "duplicate",
    });
    expect(await account(created.accountId)).toMatchObject({
      plan: "free",
      billing: { subscriptionActive: false },
    });
  });

  it("voids the open invoice before canceling, and fulfils instead when that invoice was paid meanwhile", async () => {
    const voided = await createAccount();
    const first = stripeSub("past_due", "price_test_starter");
    subscriptions.set(first.subscription, {
      ...subscriptions.get(first.subscription)!,
      invoice: "in_open1",
    });
    invoices.set("in_open1", "open");
    const firstSession = await session(voided.accountId, "starter");
    const failed = paymentFailed;
    expect(await (await sendEvent(failed(firstSession, first))).json()).toEqual({
      received: true,
      applied: true,
    });
    expect(invoices.get("in_open1")).toBe("void");
    expect(subscriptions.get(first.subscription)?.status).toBe("canceled");

    const paid = await createAccount();
    const second = stripeSub("past_due", "price_test_starter");
    subscriptions.set(second.subscription, {
      ...subscriptions.get(second.subscription)!,
      invoice: "in_paid1",
    });
    invoices.set("in_paid1", "open");
    const secondSession = await session(paid.accountId, "starter");
    const realFake = stripeHttp.fetch;
    stripeHttp.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/void")) {
        invoices.set("in_paid1", "paid");
        subscriptions.set(second.subscription, {
          ...subscriptions.get(second.subscription)!,
          status: "active",
        });
      }
      return realFake(input, init);
    };
    try {
      expect(await (await sendEvent(failed(secondSession, second))).json()).toEqual({
        received: true,
        applied: true,
      });
    } finally {
      stripeHttp.fetch = realFake;
    }
    expect(subscriptions.get(second.subscription)?.status).toBe("active");
    expect(await account(paid.accountId)).toMatchObject({
      plan: "starter",
      billing: { subscriptionActive: true },
    });
  });

  it("a failed-payment event naming a subscription its session didn't make changes nothing", async () => {
    const created = await createAccount();
    const mine = stripeSub("past_due", "price_test_starter");
    const other = stripeSub("past_due", "price_test_starter");
    const sessionId = await session(created.accountId, "starter");
    stripeSessions.set(sessionId, mine);
    const forged = evt("checkout.session.async_payment_failed", {
      id: sessionId,
      mode: "subscription",
      payment_status: "unpaid",
      ...other,
    });
    expect(await (await sendEvent(forged)).json()).toEqual({
      received: true,
      applied: false,
      reason: "subscription_mismatch",
    });
    expect(subscriptions.get(other.subscription)?.status).toBe("past_due");
  });

  it("leaves a failed Checkout for a person when its subscription billed something newer", async () => {
    const created = await createAccount();
    const ids = stripeSub("past_due", "price_test_starter");
    const sessionId = await session(created.accountId, "starter");
    const failed = paymentFailed(sessionId, ids);
    subscriptions.set(ids.subscription, {
      ...subscriptions.get(ids.subscription)!,
      invoice: "in_proration1",
    });
    invoices.set("in_proration1", "open");
    const error = vi.spyOn(console, "error");
    try {
      expect(await (await sendEvent(failed)).json()).toEqual({
        received: true,
        applied: false,
        reason: "needs_reconciliation",
      });
      await sendEvent(failed);
      expect(
        error.mock.calls.filter(
          ([entry]) => entry?.code === "billing_failed_checkout_needs_reconciliation",
        ),
      ).toEqual([
        [
          {
            code: "billing_failed_checkout_needs_reconciliation",
            subscriptionId: ids.subscription,
            sessionId,
          },
        ],
      ]);
    } finally {
      error.mockRestore();
    }
    expect(subscriptions.get(ids.subscription)?.status).toBe("past_due");
    expect(invoices.get("in_proration1")).toBe("open");
  });

  it("keeps a failed Checkout on hold when a late paid event cannot link it, then completes it with a successful link", async () => {
    const created = await createAccount();
    const ids = stripeSub("past_due", "price_test_starter");
    const sessionId = await session(created.accountId, "starter");
    const failed = paymentFailed(sessionId, ids);
    payFor(ids.subscription, "price_test_starter");
    expect(await (await sendEvent(failed)).json()).toMatchObject({
      reason: "needs_reconciliation",
    });
    invoices.set(stripeSessions.get(sessionId)!.invoice!, "paid");
    const paid = () =>
      evt("checkout.session.async_payment_succeeded", {
        id: sessionId,
        mode: "subscription",
        payment_status: "paid",
        ...ids,
      });
    await env.DB.prepare("UPDATE accounts SET stripe_customer_id = 'cus_different' WHERE id = ?")
      .bind(created.accountId)
      .run();
    const sessionState = () =>
      env.DB.prepare("SELECT completed_at, expires_at FROM checkout_sessions WHERE id = ?")
        .bind(sessionId)
        .first();
    expect(await (await sendEvent(paid())).json()).toEqual({ received: true, applied: false });
    expect(await sessionState()).toEqual({ completed_at: null, expires_at: -1 });
    await proveWebhook();
    expect(await checkoutError(created.key)).toBe("checkout_on_hold");

    await env.DB.prepare("UPDATE accounts SET stripe_customer_id = ? WHERE id = ?")
      .bind(ids.customer, created.accountId)
      .run();
    expect(await (await sendEvent(paid())).json()).toEqual({ received: true, applied: true });
    expect(await sessionState()).toEqual({ completed_at: expect.any(String), expires_at: -1 });
    expect(await account(created.accountId)).toMatchObject({
      plan: "starter",
      billing: { subscriptionActive: true },
    });
  });

  it.each([
    { expiry: null, updated: -1, code: "checkout_on_hold" },
    { expiry: 1_800_000_000, updated: -1, code: "checkout_on_hold" },
    { expiry: 1_800_000_000, updated: 0, code: "checkout_pending" },
  ])(
    "returns $code when replacing a Checkout whose expiry changes from $expiry to $updated",
    async ({ expiry, updated, code }) => {
      const created = await createAccount();
      const ids = stripeSub("canceled", "price_test_pro");
      const sessionId = await session(created.accountId);
      await env.DB.prepare("UPDATE checkout_sessions SET expires_at = ? WHERE id = ?")
        .bind(expiry, sessionId)
        .run();
      stripeSessions.set(sessionId, ids);
      await proveWebhook();
      const realFake = stripeHttp.fetch;
      stripeHttp.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(init?.method).not.toBe("POST");
        if (String(input).endsWith(`/subscriptions/${ids.subscription}`)) {
          await env.DB.prepare("UPDATE checkout_sessions SET expires_at = ? WHERE id = ?")
            .bind(updated, sessionId)
            .run();
        }
        return realFake(input, init);
      };
      try {
        expect(await checkoutError(created.key)).toBe(code);
      } finally {
        stripeHttp.fetch = realFake;
      }
      expect(
        await env.DB.prepare("SELECT expires_at, completed_at FROM checkout_sessions WHERE id = ?")
          .bind(sessionId)
          .first(),
      ).toEqual({ expires_at: updated, completed_at: null });
    },
  );

  it("reconciles without voiding when the subscription changes during the invoice lookup", async () => {
    const created = await createAccount();
    const ids = stripeSub("past_due", "price_test_starter");
    const sessionId = await session(created.accountId, "starter");
    const failed = paymentFailed(sessionId, ids);
    const original = stripeSessions.get(sessionId)?.invoice;
    const realFake = stripeHttp.fetch;
    stripeHttp.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await realFake(input, init);
      if (String(input).endsWith(`/invoices/${original}`))
        payFor(ids.subscription, "price_test_pro");
      return response;
    };
    try {
      expect(await (await sendEvent(failed)).json()).toEqual({
        received: true,
        applied: false,
        reason: "needs_reconciliation",
      });
    } finally {
      stripeHttp.fetch = realFake;
    }
    expect(invoices.get(original!)).toBe("open");
    expect(subscriptions.get(ids.subscription)?.status).toBe("active");
    expect(
      await env.DB.prepare("SELECT expires_at FROM checkout_sessions WHERE id = ?")
        .bind(sessionId)
        .first("expires_at"),
    ).toBe(-1);
  });

  it("still cancels when voiding the failed Checkout's first invoice makes Stripe mark it active", async () => {
    const created = await createAccount();
    const ids = stripeSub("past_due", "price_test_starter");
    const sessionId = await session(created.accountId, "starter");
    const failed = paymentFailed(sessionId, ids);
    const realFake = stripeHttp.fetch;
    stripeHttp.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await realFake(input, init);
      if (String(input).endsWith("/void"))
        subscriptions.set(ids.subscription, {
          ...subscriptions.get(ids.subscription)!,
          status: "active",
        });
      return response;
    };
    try {
      expect(await (await sendEvent(failed)).json()).toEqual({ received: true, applied: true });
    } finally {
      stripeHttp.fetch = realFake;
    }
    expect(subscriptions.get(ids.subscription)?.status).toBe("canceled");
    expect(await account(created.accountId)).toMatchObject({
      plan: "free",
      billing: { subscriptionActive: false },
    });
  });

  it("leaves a failed Checkout for a person when a newer invoice is paid while its invoice is voided", async () => {
    const created = await createAccount();
    const ids = stripeSub("past_due", "price_test_starter");
    const sessionId = await session(created.accountId, "starter");
    const failed = paymentFailed(sessionId, ids);
    const paid = evt("checkout.session.async_payment_succeeded", {
      id: sessionId,
      mode: "subscription",
      payment_status: "paid",
      ...ids,
    });
    const realFake = stripeHttp.fetch;
    stripeHttp.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/void")) {
        invoices.set("in_racepaid1", "paid");
        subscriptions.set(ids.subscription, {
          ...subscriptions.get(ids.subscription)!,
          status: "active",
          invoice: "in_racepaid1",
        });
        expect((await sendEvent(paid)).status).toBe(503);
      }
      return realFake(input, init);
    };
    try {
      expect(await (await sendEvent(failed)).json()).toEqual({
        received: true,
        applied: false,
        reason: "needs_reconciliation",
      });
    } finally {
      stripeHttp.fetch = realFake;
    }
    expect(subscriptions.get(ids.subscription)?.status).toBe("active");
    expect(await (await sendEvent(paid)).json()).toEqual({
      received: true,
      applied: false,
      reason: "needs_reconciliation",
    });
    expect(
      await env.DB.prepare("SELECT expires_at, completed_at FROM checkout_sessions WHERE id = ?")
        .bind(sessionId)
        .first(),
    ).toEqual({ expires_at: -1, completed_at: null });
  });

  it("leaves a canceled Checkout subscription for a person when a newer invoice landed just before the cancel", async () => {
    const created = await createAccount();
    const ids = stripeSub("past_due", "price_test_starter");
    const sessionId = await session(created.accountId, "starter");
    const failed = paymentFailed(sessionId, ids);
    const realFake = stripeHttp.fetch;
    stripeHttp.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        invoices.set("in_latepaid1", "paid");
        subscriptions.set(ids.subscription, {
          ...subscriptions.get(ids.subscription)!,
          invoice: "in_latepaid1",
        });
      }
      return realFake(input, init);
    };
    try {
      expect(await (await sendEvent(failed)).json()).toEqual({
        received: true,
        applied: false,
        reason: "needs_reconciliation",
      });
    } finally {
      stripeHttp.fetch = realFake;
    }
    await proveWebhook();
    expect(await checkoutError(created.key)).toBe("checkout_on_hold");
    expect(
      await (await sendEvent(evt("checkout.session.expired", { id: sessionId }))).json(),
    ).toEqual({ received: true, applied: false });
    expect(await checkoutError(created.key)).toBe("checkout_on_hold");
  });

  it("holds a failed Checkout while its cancel is unconfirmed, and releases it once a retry confirms nothing newer was billed", async () => {
    const created = await createAccount();
    const ids = stripeSub("past_due", "price_test_starter");
    const sessionId = await session(created.accountId, "starter");
    const failed = paymentFailed(sessionId, ids);
    const realFake = stripeHttp.fetch;
    let canceled = false;
    stripeHttp.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "DELETE") canceled = true;
      else if (canceled && String(input).includes("/subscriptions/")) {
        canceled = false;
        return Response.json({ error: {} }, { status: 500 });
      }
      return realFake(input, init);
    };
    try {
      expect((await sendEvent(failed)).status).toBe(502);
    } finally {
      stripeHttp.fetch = realFake;
    }
    expect(subscriptions.get(ids.subscription)?.status).toBe("canceled");
    await proveWebhook();
    expect(await checkoutError(created.key)).toBe("checkout_on_hold");
    expect(await (await sendEvent(failed)).json()).toEqual({ received: true, applied: true });
    expect(
      await env.DB.prepare("SELECT expires_at FROM checkout_sessions WHERE id = ?")
        .bind(sessionId)
        .first("expires_at"),
    ).toBe(0);
  });

  it("a paid Checkout whose unsettled upgrade is past_due grants only the plan it paid for", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("past_due", "price_test_pro");
    expect(
      await (
        await sendEvent(
          completed(await session(created.accountId, "starter"), customer, subscription),
        )
      ).json(),
    ).toEqual({ received: true, applied: true });
    expect((await account(created.accountId)).plan).toBe("starter");
    expect(
      await (await sendEvent(subEvent("customer.subscription.updated", subscription))).json(),
    ).toEqual({ received: true, applied: true });
    expect((await account(created.accountId)).plan).toBe("starter");
    payFor(subscription, "price_test_pro");
    expect(
      await (await sendEvent(subEvent("customer.subscription.updated", subscription))).json(),
    ).toEqual({ received: true, applied: true });
    expect((await account(created.accountId)).plan).toBe("pro");
  });

  it("past_due never upgrades a linked subscription, but downgrades and dunning on the paid plan apply", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_pro");
    await sendEvent(completed(await session(created.accountId, "pro"), customer, subscription));
    subscriptions.set(subscription, { customer, status: "past_due", price: "price_test_pro" });
    await sendEvent(subEvent("customer.subscription.updated", subscription));
    expect((await account(created.accountId)).plan).toBe("pro");
    subscriptions.set(subscription, { customer, status: "past_due", price: "price_test_starter" });
    await sendEvent(subEvent("customer.subscription.updated", subscription));
    expect((await account(created.accountId)).plan).toBe("starter");
    subscriptions.set(subscription, { customer, status: "past_due", price: "price_test_pro" });
    await sendEvent(subEvent("customer.subscription.updated", subscription));
    expect((await account(created.accountId)).plan).toBe("starter");
    payFor(subscription, "price_test_pro");
    await sendEvent(subEvent("customer.subscription.updated", subscription));
    expect((await account(created.accountId)).plan).toBe("pro");
  });

  it("a replayed Checkout completion during dunning never revokes a paid upgrade", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_starter");
    const sessionId = await session(created.accountId, "starter");
    await sendEvent(completed(sessionId, customer, subscription));
    payFor(subscription, "price_test_pro");
    await sendEvent(subEvent("customer.subscription.updated", subscription));
    expect((await account(created.accountId)).plan).toBe("pro");
    subscriptions.set(subscription, { ...subscriptions.get(subscription)!, status: "past_due" });
    expect(await (await sendEvent(completed(sessionId, customer, subscription))).json()).toEqual({
      received: true,
      applied: false,
      reason: "already_linked",
    });
    expect((await account(created.accountId)).plan).toBe("pro");
  });

  it("a retried Pro Checkout never restores Pro over a later unpaid upgrade", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_pro");
    const sessionId = await session(created.accountId, "pro");
    await sendEvent(completed(sessionId, customer, subscription));
    subscriptions.set(subscription, {
      ...subscriptions.get(subscription)!,
      status: "active",
      price: "price_test_starter",
    });
    await sendEvent(subEvent("customer.subscription.updated", subscription));
    expect((await account(created.accountId)).plan).toBe("starter");
    subscriptions.set(subscription, {
      ...subscriptions.get(subscription)!,
      status: "past_due",
      price: "price_test_pro",
    });
    expect(await (await sendEvent(completed(sessionId, customer, subscription))).json()).toEqual({
      received: true,
      applied: false,
      reason: "already_linked",
    });
    expect((await account(created.accountId)).plan).toBe("starter");
    await sendEvent(subEvent("customer.subscription.updated", subscription));
    expect((await account(created.accountId)).plan).toBe("starter");
    payFor(subscription, "price_test_pro");
    await sendEvent(subEvent("customer.subscription.updated", subscription));
    expect((await account(created.accountId)).plan).toBe("pro");
  });

  it("raises a plan only once Stripe has collected the new price: not on a deferred proration or a trial", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_starter");
    await sendEvent(completed(await session(created.accountId, "starter"), customer, subscription));
    payFor(subscription, "price_test_starter");
    subscriptions.set(subscription, {
      ...subscriptions.get(subscription)!,
      price: "price_test_pro",
    });
    expect(
      await (await sendEvent(subEvent("customer.subscription.updated", subscription))).json(),
    ).toEqual({ received: true, applied: true });
    expect((await account(created.accountId)).plan).toBe("starter");
    const open = `in_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    invoices.set(open, "open");
    invoiceLines.set(open, [{ price: "price_test_pro", amount: 9_900 }]);
    subscriptions.set(subscription, { ...subscriptions.get(subscription)!, invoice: open });
    await sendEvent(subEvent("customer.subscription.updated", subscription));
    expect((await account(created.accountId)).plan).toBe("starter");
    subscriptions.set(subscription, { ...subscriptions.get(subscription)!, status: "trialing" });
    await sendEvent(subEvent("customer.subscription.updated", subscription));
    expect((await account(created.accountId)).plan).toBe("starter");
    payFor(subscription, "price_test_pro");
    await sendEvent(subEvent("customer.subscription.updated", subscription));
    expect((await account(created.accountId)).plan).toBe("pro");
  });

  it("a renewal that bills a deferred upgrade applies it when the invoice is paid", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_starter");
    await sendEvent(completed(await session(created.accountId, "starter"), customer, subscription));
    // Upgrade with the proration deferred; at renewal Stripe drafts the Pro invoice and
    // updates the subscription before collecting it.
    const renewal = `in_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    invoices.set(renewal, "draft");
    invoiceLines.set(renewal, [{ price: "price_test_pro", amount: 9_900 }]);
    subscriptions.set(subscription, {
      ...subscriptions.get(subscription)!,
      price: "price_test_pro",
      invoice: renewal,
    });
    await sendEvent(subEvent("customer.subscription.updated", subscription));
    expect((await account(created.accountId)).plan).toBe("starter");
    invoices.set(renewal, "paid");
    const paid = evt("invoice.paid", { id: renewal, object: "invoice", subscription });
    expect(await (await sendEvent(paid)).json()).toEqual({ received: true, applied: true });
    expect((await account(created.accountId)).plan).toBe("pro");
  });

  it.each([
    ["an unavailable page", () => Response.json({}, { status: 503 })],
    ["a null page", () => Response.json(null)],
    ["a truncated page without a cursor", () => Response.json({ data: [], has_more: true })],
  ] as const)("retries the paid invoice event after %s", async (_reason, failure) => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_starter");
    await sendEvent(completed(await session(created.accountId, "starter"), customer, subscription));
    payFor(subscription, "price_test_pro");
    const invoice = subscriptions.get(subscription)!.invoice!;
    invoiceLines.set(invoice, [
      { price: "price_test_pro", amount: 4_000 },
      { price: "price_test_starter", amount: -1_000 },
    ]);
    const paid = evt("invoice.paid", { id: invoice, subscription });
    const realFake = stripeHttp.fetch;
    stripeHttp.fetch = (input, init) =>
      String(input).includes(`/invoices/${invoice}/lines?`)
        ? Promise.resolve(failure())
        : realFake(input, init);
    try {
      expect((await sendEvent(paid)).status).toBe(502);
      expect((await account(created.accountId)).plan).toBe("starter");
    } finally {
      stripeHttp.fetch = realFake;
    }
    expect(await (await sendEvent(paid)).json()).toEqual({ received: true, applied: true });
    expect((await account(created.accountId)).plan).toBe("pro");
  });

  it("a downgrade's credit for the higher price never settles a later unpaid upgrade, wherever the lines are", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_pro");
    await sendEvent(completed(await session(created.accountId, "pro"), customer, subscription));
    const proration = `in_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    invoices.set(proration, "paid");
    invoiceLines.set(proration, [
      { price: "price_test_starter", amount: 1_000 },
      { price: "price_test_pro", amount: -5_000 },
    ]);
    subscriptions.set(subscription, {
      ...subscriptions.get(subscription)!,
      price: "price_test_starter",
      invoice: proration,
    });
    await sendEvent(subEvent("customer.subscription.updated", subscription));
    expect((await account(created.accountId)).plan).toBe("starter");
    subscriptions.set(subscription, {
      ...subscriptions.get(subscription)!,
      price: "price_test_pro",
    });
    await sendEvent(subEvent("customer.subscription.updated", subscription));
    expect((await account(created.accountId)).plan).toBe("starter");
    const charged = `in_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    invoices.set(charged, "paid");
    invoiceLines.set(charged, [
      { price: "price_test_starter", amount: -1_000 },
      { price: "price_test_pro", amount: 4_000 },
    ]);
    subscriptions.set(subscription, { ...subscriptions.get(subscription)!, invoice: charged });
    expect(
      await (await sendEvent(subEvent("customer.subscription.updated", subscription))).json(),
    ).toEqual({ received: true, applied: true });
    expect((await account(created.accountId)).plan).toBe("pro");
  });

  it.each([
    ["a paid invoice with zero collection", 0, [{ price: "price_test_pro", amount: 4_000 }]],
    [
      "the right price on another item",
      4_000,
      [{ price: "price_test_pro", amount: 4_000, item: "si_other" }],
    ],
    [
      "a matching credit on a later page",
      1_000,
      [
        { price: "price_test_pro", amount: 4_000 },
        { price: "price_test_pro", amount: -4_000, legacy: true },
        { price: "price_other", amount: 1_000 },
      ],
    ],
    [
      "a fully discounted matching line",
      1_000,
      [
        { price: "price_test_pro", amount: 4_000, credit: 4_000 },
        { price: "price_other", amount: 1_000 },
      ],
    ],
    [
      "payment that could all cover an unrelated charge",
      1_000,
      [
        { price: "price_test_pro", amount: 4_000 },
        { price: "price_other", amount: 1_000 },
        { price: "price_other", amount: -4_000 },
      ],
    ],
  ] as const)("keeps the previous plan for %s", async (_reason, collected, lines) => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_starter");
    await sendEvent(completed(await session(created.accountId, "starter"), customer, subscription));
    payFor(subscription, "price_test_pro");
    const invoice = subscriptions.get(subscription)!.invoice!;
    invoiceLines.set(invoice, [...lines]);
    invoiceCollections.set(invoice, collected);
    expect((await sendEvent(subEvent("customer.subscription.updated", subscription))).status).toBe(
      200,
    );
    expect((await account(created.accountId)).plan).toBe("starter");
  });

  it("refuses an admin plan edit on an account its Stripe subscription bills, but allows other edits", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_pro");
    await sendEvent(completed(await session(created.accountId, "pro"), customer, subscription));
    const edit = await admin(`/v1/admin/accounts/${created.accountId}`, "PATCH", { plan: "free" });
    expect(edit.status).toBe(409);
    expect(((await edit.json()) as { error: { code: string } }).error.code).toBe(
      "plan_managed_by_billing",
    );
    expect(
      (
        await admin(`/v1/admin/accounts/${created.accountId}`, "PATCH", {
          plan: "pro",
          monthlyQuota: 5,
        })
      ).status,
    ).toBe(200);
    const unbilled = await createAccount();
    expect(
      (await admin(`/v1/admin/accounts/${unbilled.accountId}`, "PATCH", { plan: "starter" }))
        .status,
    ).toBe(200);
  });

  it("an unpaid subscription drops to Free but stays linked, so paying it later restores the plan", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_pro");
    await sendEvent(completed(await session(created.accountId, "pro"), customer, subscription));
    subscriptions.set(subscription, { customer, status: "unpaid", price: "price_test_pro" });
    expect(
      await (await sendEvent(subEvent("customer.subscription.updated", subscription))).json(),
    ).toEqual({ received: true, applied: true });
    expect(await account(created.accountId)).toMatchObject({
      plan: "free",
      billing: { subscriptionActive: true },
    });
    payFor(subscription, "price_test_pro");
    expect(
      await (await sendEvent(subEvent("customer.subscription.updated", subscription))).json(),
    ).toEqual({ received: true, applied: true });
    expect((await account(created.accountId)).plan).toBe("pro");
  });

  describe("hand-set limits", () => {
    const FREE = { requestsPerMinute: 60, monthlyQuota: 10_000 };
    const STARTER = { requestsPerMinute: 300, monthlyQuota: 250_000 };
    const PRO = { requestsPerMinute: 1_200, monthlyQuota: 2_000_000 };
    const CONTRACT = { requestsPerMinute: 6_000, monthlyQuota: 50_000_000 };
    type HandSet = { requestsPerMinute?: number | null; monthlyQuota?: number | null };

    const setLimits = async (accountId: string, limits: HandSet) =>
      expect((await admin(`/v1/admin/accounts/${accountId}`, "PATCH", limits)).status).toBe(200);
    const link = async (accountId: string, plan: string) => {
      const ids = stripeSub("active", `price_test_${plan}`);
      const event = completed(await session(accountId, plan), ids.customer, ids.subscription);
      expect(await (await sendEvent(event)).json()).toEqual({ received: true, applied: true });
      return ids.subscription;
    };
    const linked = async (plan: string, limits: HandSet) => {
      const { accountId } = await createAccount();
      const subscription = await link(accountId, plan);
      await setLimits(accountId, limits);
      return { accountId, subscription };
    };
    const update = async (subscription: string) =>
      (await sendEvent(subEvent("customer.subscription.updated", subscription))).json();
    const setStatus = (subscription: string, status: string) =>
      subscriptions.set(subscription, { ...subscriptions.get(subscription)!, status });
    /** Runs `edit` after the webhook's first Stripe read has its answer and before billing writes. */
    const duringRead = async (edit: () => Promise<unknown>, deliver: () => Promise<unknown>) => {
      const realFake = stripeHttp.fetch;
      let edited = false;
      stripeHttp.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await realFake(input, init);
        if (!edited) {
          edited = true;
          await edit();
        }
        return response;
      };
      try {
        await deliver();
      } finally {
        stripeHttp.fetch = realFake;
      }
      expect(edited).toBe(true);
    };

    it.each(["canceled", "incomplete_expired"])(
      "a subscription that is %s takes Free's limits",
      async (status) => {
        const { accountId, subscription } = await linked("pro", CONTRACT);
        setStatus(subscription, status);
        await sendEvent(subEvent("customer.subscription.deleted", subscription));
        expect(await account(accountId)).toMatchObject({ plan: "free", limits: FREE });
        await admin(`/v1/admin/accounts/${accountId}`, "PATCH", { plan: "pro" });
        expect(await account(accountId)).toMatchObject({ limits: PRO });
      },
    );

    it.each<[string, HandSet, HandSet]>([
      ["a lower quota is removed", { monthlyQuota: 20_000 }, STARTER],
      ["higher limits stay", CONTRACT, CONTRACT],
      [
        "each limit is compared on its own",
        { requestsPerMinute: 100, monthlyQuota: 50_000_000 },
        { requestsPerMinute: 300, monthlyQuota: 50_000_000 },
      ],
    ])("buying Starter on Free: %s", async (_name, handSet, limits) => {
      const { accountId } = await createAccount();
      await setLimits(accountId, handSet);
      await link(accountId, "starter");
      expect(await account(accountId)).toMatchObject({ plan: "starter", limits });
    });

    it("a paid upgrade applies the same rule, and later events of that plan leave a new edit alone", async () => {
      const { accountId, subscription } = await linked("starter", {
        requestsPerMinute: 400,
        monthlyQuota: 3_000_000,
      });
      payFor(subscription, "price_test_pro");
      await update(subscription);
      const limits = { requestsPerMinute: 1_200, monthlyQuota: 3_000_000 };
      expect(await account(accountId)).toMatchObject({ plan: "pro", limits });
      await setLimits(accountId, { requestsPerMinute: 10, monthlyQuota: 20 });
      await update(subscription);
      expect(await account(accountId)).toMatchObject({
        plan: "pro",
        limits: { requestsPerMinute: 10, monthlyQuota: 20 },
      });
    });

    it.each([
      ["past_due", "pro"],
      ["unpaid", "free"],
    ])("a late payment (%s) keeps a contract, also once it is paid", async (status, plan) => {
      const { accountId, subscription } = await linked("pro", CONTRACT);
      setStatus(subscription, status);
      await update(subscription);
      expect(await account(accountId)).toMatchObject({ plan, limits: CONTRACT });
      payFor(subscription, "price_test_pro");
      await update(subscription);
      expect(await account(accountId)).toMatchObject({ plan: "pro", limits: CONTRACT });
    });

    it("an unpaid subscription that then ends takes Free's limits", async () => {
      const { accountId, subscription } = await linked("pro", CONTRACT);
      setStatus(subscription, "unpaid");
      await update(subscription);
      setStatus(subscription, "canceled");
      await update(subscription);
      expect(await account(accountId)).toMatchObject({ plan: "free", limits: FREE });
    });

    it("a move to a lower paid plan keeps the limits and logs it once, only when some are set", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const kept = () =>
        warn.mock.calls
          .map(([entry]) => entry as { code: string })
          .filter(({ code }) => code === "billing_hand_set_limits_kept");
      try {
        const { accountId, subscription } = await linked("pro", CONTRACT);
        const plain = await linked("pro", {});
        for (const id of [subscription, plain.subscription]) {
          payFor(id, "price_test_starter");
          await update(id);
          await update(id);
        }
        expect(await account(accountId)).toMatchObject({ plan: "starter", limits: CONTRACT });
        expect(await account(plain.accountId)).toMatchObject({ plan: "starter", limits: STARTER });
        const entry = { code: "billing_hand_set_limits_kept", from: "pro", to: "starter" };
        expect(kept()).toEqual([{ ...entry, subscriptionId: subscription }]);

        const granted = await createAccount();
        await admin(`/v1/admin/accounts/${granted.accountId}`, "PATCH", {
          plan: "pro",
          monthlyQuota: 20_000,
        });
        const bought = await link(granted.accountId, "starter");
        expect(await account(granted.accountId)).toMatchObject({
          plan: "starter",
          limits: { monthlyQuota: 20_000 },
        });
        expect(kept().slice(1)).toEqual([{ ...entry, subscriptionId: bought }]);
      } finally {
        warn.mockRestore();
      }
    });

    it("never touches an internal account's limits", async () => {
      const { accountId, subscription } = await linked("pro", CONTRACT);
      await env.DB.prepare("UPDATE accounts SET plan = 'internal' WHERE id = ?")
        .bind(accountId)
        .run();
      setStatus(subscription, "canceled");
      await update(subscription);
      expect(await account(accountId)).toMatchObject({ plan: "internal", limits: CONTRACT });
    });

    it.each<[string, HandSet, HandSet, HandSet]>([
      ["a contract agreed", { monthlyQuota: 20_000 }, CONTRACT, CONTRACT],
      ["a contract removed", CONTRACT, { requestsPerMinute: null, monthlyQuota: null }, PRO],
      [
        "a lower limit set",
        CONTRACT,
        { monthlyQuota: 5_000 },
        { ...CONTRACT, monthlyQuota: PRO.monthlyQuota },
      ],
    ])(
      "decides from the row it writes: %s during the Stripe read",
      async (_name, before, edit, limits) => {
        const buyer = await createAccount();
        await setLimits(buyer.accountId, before);
        await duringRead(
          () => setLimits(buyer.accountId, edit),
          () => link(buyer.accountId, "pro"),
        );
        expect(await account(buyer.accountId)).toMatchObject({ plan: "pro", limits });

        const { accountId, subscription } = await linked("starter", before);
        payFor(subscription, "price_test_pro");
        await duringRead(
          () => setLimits(accountId, edit),
          () => update(subscription),
        );
        expect(await account(accountId)).toMatchObject({ plan: "pro", limits });
      },
    );

    it("keeps an edit made while Stripe is read for a late payment or a lower plan", async () => {
      for (const [change, plan] of [
        [(id: string) => setStatus(id, "unpaid"), "free"],
        [(id: string) => payFor(id, "price_test_starter"), "starter"],
      ] as const) {
        const { accountId, subscription } = await linked("pro", { monthlyQuota: 20_000 });
        change(subscription);
        await duringRead(
          () => setLimits(accountId, CONTRACT),
          () => update(subscription),
        );
        expect(await account(accountId)).toMatchObject({ plan, limits: CONTRACT });
      }
    });
  });

  it("never links a session that was released for a replacement Checkout", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_pro");
    const sessionId = await session(created.accountId, "pro");
    await env.DB.prepare("UPDATE checkout_sessions SET expires_at = 0 WHERE id = ?")
      .bind(sessionId)
      .run();
    expect(await (await sendEvent(completed(sessionId, customer, subscription))).json()).toEqual({
      received: true,
      applied: false,
    });
    expect(await account(created.accountId)).toMatchObject({
      plan: "free",
      billing: { subscriptionActive: false },
    });
  });

  it("an observation that grants nothing still advances the revision", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_starter");
    await sendEvent(completed(await session(created.accountId, "starter"), customer, subscription));
    const revision = () =>
      env.DB.prepare("SELECT revision FROM accounts WHERE id = ?")
        .bind(created.accountId)
        .first<number>("revision");
    const before = await revision();
    subscriptions.set(subscription, { customer, status: "active", price: "price_unmapped" });
    expect(
      await (await sendEvent(subEvent("customer.subscription.updated", subscription))).json(),
    ).toEqual({ received: true, applied: false, reason: "no_access_change" });
    expect(await revision()).toBe((before as number) + 1);
  });

  it("a same-plan reconciliation still advances the revision, so an older read in flight reads again", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_starter");
    await sendEvent(completed(await session(created.accountId, "starter"), customer, subscription));
    const revision = () =>
      env.DB.prepare("SELECT revision FROM accounts WHERE id = ?")
        .bind(created.accountId)
        .first<number>("revision");
    const before = await revision();
    expect(
      await (await sendEvent(subEvent("customer.subscription.updated", subscription))).json(),
    ).toEqual({ received: true, applied: true });
    expect(await revision()).toBe((before as number) + 1);
  });

  it("links and completes the session together: a failed link leaves the session for Stripe's retry", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_pro");
    const sessionId = await session(created.accountId, "pro");
    const holder = await createAccount();
    await env.DB.prepare("UPDATE accounts SET stripe_subscription_id = ? WHERE id = ?")
      .bind(subscription, holder.accountId)
      .run();
    expect((await sendEvent(completed(sessionId, customer, subscription))).status).toBe(500);
    expect(
      await env.DB.prepare("SELECT completed_at FROM checkout_sessions WHERE id = ?")
        .bind(sessionId)
        .first("completed_at"),
    ).toBeNull();
  });

  it("a failed payment retries when Stripe won't cancel, and never cancels a subscription an account holds", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("past_due", "price_test_starter");
    const sessionId = await session(created.accountId, "starter");
    const failed = paymentFailed(sessionId, { customer, subscription });
    const realFake = stripeHttp.fetch;
    stripeHttp.fetch = async (input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "DELETE"
        ? Response.json({ error: {} }, { status: 500 })
        : realFake(input, init);
    try {
      expect((await sendEvent(failed)).status).toBe(502);
    } finally {
      stripeHttp.fetch = realFake;
    }
    expect(
      await env.DB.prepare("SELECT expires_at FROM checkout_sessions WHERE id = ?")
        .bind(sessionId)
        .first("expires_at"),
    ).toBe(-2);
    await env.DB.prepare("UPDATE accounts SET stripe_subscription_id = ? WHERE id = ?")
      .bind(subscription, created.accountId)
      .run();
    expect(await (await sendEvent(failed)).json()).toEqual({ received: true, applied: false });
    expect(subscriptions.get(subscription)?.status).toBe("past_due");
  });

  it("links a paid Checkout whose price changed before its completion event, so access is granted", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_pro");
    const sessionId = await session(created.accountId, "pro");
    subscriptions.set(subscription, { customer, status: "active", price: "price_test_starter" });
    expect(
      await (await sendEvent(subEvent("customer.subscription.updated", subscription))).json(),
    ).toEqual({ received: true, applied: false, reason: "not_current_subscription" });
    expect(await (await sendEvent(completed(sessionId, customer, subscription))).json()).toEqual({
      received: true,
      applied: true,
    });
    expect(await account(created.accountId)).toMatchObject({
      plan: "starter",
      billing: { customerLinked: true, subscriptionActive: true },
    });
    subscriptions.set(subscription, { customer, status: "active", price: "price_unknown" });
    expect(
      await (await sendEvent(subEvent("customer.subscription.updated", subscription))).json(),
    ).toEqual({ received: true, applied: false, reason: "no_access_change" });
    expect((await account(created.accountId)).plan).toBe("starter");
    subscriptions.set(subscription, { customer, status: "canceled", price: "price_unknown" });
    expect(
      await (await sendEvent(subEvent("customer.subscription.deleted", subscription))).json(),
    ).toEqual({ received: true, applied: true });
    expect(await account(created.accountId)).toMatchObject({
      plan: "free",
      billing: { subscriptionActive: false },
    });
  });

  it("a write that raced a parallel event reads Stripe again, so the stale plan never lands", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_starter");
    await sendEvent(completed(await session(created.accountId, "starter"), customer, subscription));
    subscriptions.set(subscription, { customer, status: "active", price: "price_test_pro" });
    const realFake = stripeHttp.fetch;
    let reads = 0;
    stripeHttp.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = await (await realFake(input, init)).text();
      if (++reads === 1) {
        subscriptions.set(subscription, {
          customer,
          status: "active",
          price: "price_test_starter",
        });
        await env.DB.prepare(
          "UPDATE accounts SET plan = 'starter', revision = revision + 1 WHERE id = ?",
        )
          .bind(created.accountId)
          .run();
      }
      return new Response(body, { headers: { "Content-Type": "application/json" } });
    };
    try {
      expect(
        await (await sendEvent(subEvent("customer.subscription.updated", subscription))).json(),
      ).toEqual({ received: true, applied: true });
    } finally {
      stripeHttp.fetch = realFake;
    }
    expect(reads).toBe(2);
    expect((await account(created.accountId)).plan).toBe("starter");
  });

  it.each(["first link", "later update"])(
    "limit and status edits during a %s neither block billing nor get overwritten",
    async (path) => {
      const created = await createAccount();
      const { customer, subscription } = stripeSub("active", "price_test_starter");
      let event = completed(await session(created.accountId, "starter"), customer, subscription);
      if (path === "later update") {
        await sendEvent(event);
        payFor(subscription, "price_test_pro");
        event = subEvent("customer.subscription.updated", subscription);
      }
      const realFake = stripeHttp.fetch;
      // Above both plans' quotas, because an upgrade removes a lower hand-set limit.
      const quota = 5_000_000;
      let edits = 0;
      stripeHttp.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await realFake(input, init);
        edits++;
        const edit = await admin(`/v1/admin/accounts/${created.accountId}`, "PATCH", {
          monthlyQuota: quota + edits,
          status: "suspended",
        });
        expect(edit.status).toBe(200);
        return response;
      };
      try {
        const response = await sendEvent(event);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ received: true, applied: true });
      } finally {
        stripeHttp.fetch = realFake;
      }
      expect(edits).toBeGreaterThan(0);
      expect(await account(created.accountId)).toMatchObject({
        plan: path === "first link" ? "starter" : "pro",
        status: "suspended",
        limits: { monthlyQuota: quota + edits },
      });
      expect(await (await sendEvent(event)).json()).toEqual({
        received: true,
        applied: false,
        reason: "duplicate",
      });
    },
  );

  it("a plan edit during a first link is not overwritten by the older Stripe read", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_starter");
    const event = completed(await session(created.accountId, "starter"), customer, subscription);
    const realFake = stripeHttp.fetch;
    let edited = false;
    stripeHttp.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await realFake(input, init);
      if (!edited) {
        edited = true;
        subscriptions.set(subscription, { customer, status: "active", price: "price_unmapped" });
        const edit = await admin(`/v1/admin/accounts/${created.accountId}`, "PATCH", {
          plan: "pro",
          monthlyQuota: 7,
        });
        expect(edit.status).toBe(200);
      }
      return response;
    };
    try {
      expect(await (await sendEvent(event)).json()).toEqual({ received: true, applied: true });
    } finally {
      stripeHttp.fetch = realFake;
    }
    expect(await account(created.accountId)).toMatchObject({
      plan: "pro",
      limits: { monthlyQuota: 7 },
      billing: { subscriptionActive: true },
    });
  });

  it("links a paid Checkout whose current price maps to no plan, without granting a paid plan", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_unrelated");
    expect(
      await (
        await sendEvent(
          completed(await session(created.accountId, "business"), customer, subscription),
        )
      ).json(),
    ).toEqual({ received: true, applied: true });
    expect(await account(created.accountId)).toMatchObject({
      plan: "free",
      billing: { customerLinked: true, subscriptionActive: true },
    });
    payFor(subscription, "price_test_pro");
    expect(
      await (await sendEvent(subEvent("customer.subscription.updated", subscription))).json(),
    ).toEqual({ received: true, applied: true });
    expect((await account(created.accountId)).plan).toBe("pro");
  });

  it("a failed delayed payment that Stripe already collected on retry fulfils the session instead of canceling", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_starter");
    subscriptions.set(subscription, {
      customer,
      status: "active",
      price: "price_test_starter",
      invoice: "in_collected1",
    });
    invoices.set("in_collected1", "paid");
    const sessionId = await session(created.accountId, "starter");
    const failed = paymentFailed(sessionId, { customer, subscription });
    expect(await (await sendEvent(failed)).json()).toEqual({ received: true, applied: true });
    expect(subscriptions.get(subscription)?.status).toBe("active");
    expect(await account(created.accountId)).toMatchObject({
      plan: "starter",
      billing: { subscriptionActive: true },
    });
  });

  it("links each session once, and never to a different Stripe customer", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub();
    const sessionId = await session(created.accountId);
    expect(await (await sendEvent(completed(sessionId, customer, subscription))).json()).toEqual({
      received: true,
      applied: true,
    });
    expect(await (await sendEvent(completed(sessionId, customer, subscription))).json()).toEqual({
      received: true,
      applied: false,
      reason: "already_linked",
    });
    const other = await createAccount();
    const mismatch = stripeSub();
    expect(
      await (
        await sendEvent(
          completed(await session(other.accountId), `cus_other`, mismatch.subscription),
        )
      ).json(),
    ).toEqual({ received: true, applied: false, reason: "subscription_not_active" });
  });

  it("a cancellation racing the Checkout link is caught by the re-read after commit", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_pro");
    const sessionId = await session(created.accountId, "pro");
    const realFake = stripeHttp.fetch;
    let reads = 0;
    stripeHttp.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      reads++;
      if (reads === 2)
        subscriptions.set(subscription, { customer, status: "canceled", price: "price_test_pro" });
      return realFake(input, init);
    };
    try {
      expect(await (await sendEvent(completed(sessionId, customer, subscription))).json()).toEqual({
        received: true,
        applied: true,
      });
    } finally {
      stripeHttp.fetch = realFake;
    }
    expect(await account(created.accountId)).toMatchObject({
      plan: "free",
      billing: { subscriptionActive: false },
    });
  });

  it("claims a Checkout event only after the re-read succeeds, so Stripe's retry finishes it", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_pro");
    const sessionId = await session(created.accountId, "pro");
    const event = completed(sessionId, customer, subscription);
    const realFake = stripeHttp.fetch;
    let reads = 0;
    stripeHttp.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      reads++;
      if (reads === 2) {
        subscriptions.set(subscription, { customer, status: "canceled", price: "price_test_pro" });
        return Response.json({ error: {} }, { status: 500 });
      }
      return realFake(input, init);
    };
    try {
      expect((await sendEvent(event)).status).toBe(502);
    } finally {
      stripeHttp.fetch = realFake;
    }
    expect(await account(created.accountId)).toMatchObject({ plan: "pro" });
    expect(await (await sendEvent(event)).json()).toEqual({ received: true, applied: true });
    expect(await account(created.accountId)).toMatchObject({
      plan: "free",
      billing: { subscriptionActive: false },
    });
    expect(await (await sendEvent(event)).json()).toEqual({
      received: true,
      applied: false,
      reason: "duplicate",
    });
  });

  it("fulfils the plan a Checkout sold even after its price is no longer configured", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_retired_pro");
    const sessionId = `cs_test_${crypto.randomUUID().slice(0, 12)}`;
    await env.DB.prepare(
      "INSERT INTO checkout_sessions (id, account_id, plan, price_id, created_at) VALUES (?, ?, 'pro', 'price_retired_pro', ?)",
    )
      .bind(sessionId, created.accountId, new Date().toISOString())
      .run();
    expect(await (await sendEvent(completed(sessionId, customer, subscription))).json()).toEqual({
      received: true,
      applied: true,
    });
    expect(await account(created.accountId)).toMatchObject({
      plan: "pro",
      billing: { subscriptionActive: true },
    });
    subscriptions.set(subscription, { customer, status: "past_due", price: "price_retired_pro" });
    expect(
      await (await sendEvent(subEvent("customer.subscription.updated", subscription))).json(),
    ).toMatchObject({ received: true });
    expect(await account(created.accountId)).toMatchObject({ plan: "pro" });
  });

  it("a delayed older Checkout never replaces a newer subscription", async () => {
    const created = await createAccount();
    const older = stripeSub("active", "price_test_starter");
    const newer = stripeSub("active", "price_test_pro");
    const olderSession = await session(created.accountId, "starter");
    const newerSession = await session(created.accountId, "pro");
    expect(
      await (await sendEvent(completed(newerSession, newer.customer, newer.subscription))).json(),
    ).toEqual({ received: true, applied: true });
    subscriptions.set(older.subscription, {
      customer: newer.customer,
      status: "active",
      price: "price_test_starter",
    });
    expect(
      await (await sendEvent(completed(olderSession, newer.customer, older.subscription))).json(),
    ).toEqual({ received: true, applied: false });
    expect((await account(created.accountId)).plan).toBe("pro");
  });

  it("refuses a second Checkout while the account has a subscription", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub();
    await sendEvent(completed(await session(created.accountId), customer, subscription));
    const response = await call("/v1/billing/checkout", {
      key: created.key,
      method: "POST",
      body: JSON.stringify({
        plan: "pro",
        successUrl: "https://example.com/ok",
        cancelUrl: "https://example.com/no",
      }),
    });
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      "subscription_exists",
    );
  });

  it("ignores sessions this deployment did not create, even with our account id in them", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub();
    const foreign = evt("checkout.session.completed", {
      id: "cs_foreign",
      mode: "subscription",
      payment_status: "paid",
      customer,
      subscription,
      client_reference_id: created.accountId,
      metadata: { account_id: created.accountId, plan: "business" },
    });
    expect(await (await sendEvent(foreign)).json()).toEqual({
      received: true,
      applied: false,
      reason: "unknown_session",
    });
    expect((await account(created.accountId)).plan).toBe("free");
  });

  it("never lets an old subscription's events change the current plan", async () => {
    const created = await createAccount();
    const first = stripeSub("active", "price_test_starter");
    await sendEvent(
      completed(await session(created.accountId, "starter"), first.customer, first.subscription),
    );
    subscriptions.set(first.subscription, {
      customer: first.customer,
      status: "canceled",
      price: "price_test_starter",
    });
    await sendEvent(subEvent("customer.subscription.deleted", first.subscription));
    const second = stripeSub("active", "price_test_pro");
    subscriptions.set(second.subscription, {
      customer: first.customer,
      status: "active",
      price: "price_test_pro",
    });
    expect(
      await (
        await sendEvent(
          completed(await session(created.accountId, "pro"), first.customer, second.subscription),
        )
      ).json(),
    ).toEqual({ received: true, applied: true });
    expect((await account(created.accountId)).plan).toBe("pro");
    expect(
      await (await sendEvent(subEvent("customer.subscription.updated", first.subscription))).json(),
    ).toEqual({ received: true, applied: false, reason: "not_current_subscription" });
    expect((await account(created.accountId)).plan).toBe("pro");
  });

  it("changes nothing for a state that grants no access change, and ignores unrelated events", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub("active", "price_test_pro");
    await sendEvent(completed(await session(created.accountId), customer, subscription));
    subscriptions.set(subscription, { customer, status: "incomplete", price: "price_test_pro" });
    expect(
      await (await sendEvent(subEvent("customer.subscription.updated", subscription))).json(),
    ).toEqual({ received: true, applied: false, reason: "no_access_change" });
    expect((await account(created.accountId)).plan).toBe("pro");
    expect(await (await sendEvent(evt("invoice.paid", {}))).json()).toEqual({
      received: true,
      applied: false,
    });
  });

  it("returns 502 when Stripe cannot be read, so Stripe retries the event", async () => {
    const created = await createAccount();
    const sessionId = await session(created.accountId);
    const response = await sendEvent(completed(sessionId, "cus_x", "sub_missing"));
    expect(response.status).toBe(502);
  });

  it("never changes the internal account's plan", async () => {
    const created = await createAccount({ plan: "internal" });
    const { customer, subscription } = stripeSub();
    expect(
      await (
        await sendEvent(completed(await session(created.accountId), customer, subscription))
      ).json(),
    ).toEqual({ received: true, applied: false });
    await env.DB.prepare("UPDATE accounts SET stripe_subscription_id = ? WHERE id = ?")
      .bind(subscription, created.accountId)
      .run();
    subscriptions.set(subscription, { customer, status: "canceled", price: "price_test_pro" });
    expect(
      await (await sendEvent(subEvent("customer.subscription.deleted", subscription))).json(),
    ).toEqual({ received: true, applied: false });
    expect((await account(created.accountId)).plan).toBe("internal");
  });

  it("records nothing when the change fails, so Stripe's retry applies it", async () => {
    const holder = await createAccount();
    const created = await createAccount();
    const { customer, subscription } = stripeSub();
    await env.DB.prepare("UPDATE accounts SET stripe_subscription_id = ? WHERE id = ?")
      .bind(subscription, holder.accountId)
      .run();
    const event = completed(await session(created.accountId), customer, subscription);
    expect((await sendEvent(event)).status).toBe(500);
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM billing_events WHERE id = ?")
        .bind(event.id)
        .first("n"),
    ).toBe(0);
    await env.DB.prepare("UPDATE accounts SET stripe_subscription_id = NULL WHERE id = ?")
      .bind(holder.accountId)
      .run();
    expect(await (await sendEvent(event)).json()).toEqual({ received: true, applied: true });
  });

  it("applies the change even if the limiter sync fails, and the limiter heals from the revision", async () => {
    const created = await createAccount();
    const { customer, subscription } = stripeSub();
    const event = completed(await session(created.accountId), customer, subscription);
    const payload = JSON.stringify(event);
    const worker = (await import("../src/index")).default;
    const { createExecutionContext } = await import("cloudflare:test");
    const brokenLimiter = {
      idFromName: () => ({}),
      get: () => ({ configure: () => Promise.reject(new Error("down")) }),
    } as unknown as typeof env.LIMITER;
    const response = await worker.fetch(
      new Request("https://game-data-api.test/v1/billing/webhook", {
        method: "POST",
        body: payload,
        headers: { "Stripe-Signature": await sign(payload) },
      }),
      { ...env, LIMITER: brokenLimiter },
      createExecutionContext(),
    );
    expect(await response.json()).toEqual({ received: true, applied: true });
    const usage = (await (await call("/v1/usage", { key: created.key })).json()) as {
      quota: { limit: number };
    };
    expect(usage.quota.limit).toBe(2_000_000);
  });

  it("returns 503 when no webhook secret is configured", async () => {
    const worker = (await import("../src/index")).default;
    const { createExecutionContext } = await import("cloudflare:test");
    const response = await worker.fetch(
      new Request("https://game-data-api.test/v1/billing/webhook", { method: "POST", body: "{}" }),
      { ...env, STRIPE_WEBHOOK_SECRET: undefined },
      createExecutionContext(),
    );
    expect(response.status).toBe(503);
  });
});
