import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  assertTestModeKey,
  billingChangeFor,
  checkoutEnabled,
  parseSignatureHeader,
  createCheckoutSession,
  planForPrice,
  verifyStripeSignature,
  type BillingConfig,
} from "../src/billing";
import { admin, call, createAccount, migrate } from "./helpers";

beforeAll(migrate);

const SECRET = "whsec_test_only_secret";

async function sign(payload: string, secret = SECRET, timestamp = Math.floor(Date.now() / 1000)): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${payload}`));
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

const config: BillingConfig = { secretKey: "sk_test_abc123", webhookSecret: SECRET, prices: { starter: "price_s", pro: "price_p" } };

describe("Stripe test mode guard", () => {
  it("accepts only test secret keys", () => {
    expect(() => assertTestModeKey("sk_test_abc")).not.toThrow();
    expect(() => assertTestModeKey("rk_test_abc")).not.toThrow();
    for (const live of ["sk_live_abc", "rk_live_abc", "pk_test_abc", ""]) expect(() => assertTestModeKey(live)).toThrow();
    expect(checkoutEnabled({ ...config, secretKey: "sk_live_abc" })).toBe(false);
    expect(checkoutEnabled({ ...config, secretKey: undefined })).toBe(false);
    expect(checkoutEnabled(config)).toBe(true);
  });
});

describe("webhook signatures", () => {
  it("verifies v1 signatures within the tolerance and rejects everything else", async () => {
    const payload = '{"id":"evt_1"}';
    const now = 1_800_000_000;
    expect(await verifyStripeSignature(payload, await sign(payload, SECRET, now), SECRET, now)).toBe(true);
    expect(await verifyStripeSignature(payload, `${await sign(payload, SECRET, now)},v1=deadbeef`, SECRET, now)).toBe(true);
    expect(await verifyStripeSignature(payload, await sign(payload, SECRET, now - 301), SECRET, now)).toBe(false);
    expect(await verifyStripeSignature(payload, await sign(payload, "whsec_other", now), SECRET, now)).toBe(false);
    expect(await verifyStripeSignature(payload + " ", await sign(payload, SECRET, now), SECRET, now)).toBe(false);
    expect(await verifyStripeSignature(payload, null, SECRET, now)).toBe(false);
    expect(await verifyStripeSignature(payload, "t=abc,v1=00", SECRET, now)).toBe(false);
    expect(await verifyStripeSignature(payload, `t=${now}`, SECRET, now)).toBe(false);
  });
});

describe("billing changes", () => {
  const event = (type: string, object: Record<string, unknown>) => ({ id: "evt", type, livemode: false, created: 1, data: { object } });
  const paidSession = { id: "cs_1", mode: "subscription", payment_status: "paid", customer: "cus_1", subscription: "sub_1" };

  it("links only paid subscription Checkout sessions", () => {
    expect(billingChangeFor(config, event("checkout.session.completed", paidSession))).toEqual({ kind: "link", sessionId: "cs_1", customerId: "cus_1", subscriptionId: "sub_1" });
    expect(billingChangeFor(config, event("checkout.session.async_payment_succeeded", paidSession))).toMatchObject({ kind: "link" });
    expect(billingChangeFor(config, event("checkout.session.completed", { ...paidSession, payment_status: "no_payment_required" }))).toMatchObject({ kind: "link" });
    for (const broken of [{ payment_status: "unpaid" }, { mode: "payment" }, { subscription: null }, { customer: null }, { id: 5 }]) {
      expect(billingChangeFor(config, event("checkout.session.completed", { ...paidSession, ...broken }))).toEqual({ kind: "ignore" });
    }
  });

  it("maps subscription updates by price, and ends on delete or terminal status", () => {
    const sub = (status: string, price = "price_s") => ({ id: "sub_1", status, items: { data: [{ price: { id: price } }] } });
    expect(billingChangeFor(config, event("customer.subscription.updated", sub("active")))).toEqual({ kind: "plan", subscriptionId: "sub_1", plan: "starter", ended: false });
    expect(billingChangeFor(config, event("customer.subscription.updated", sub("trialing", "price_p")))).toMatchObject({ plan: "pro" });
    expect(billingChangeFor(config, event("customer.subscription.updated", sub("past_due")))).toMatchObject({ plan: "starter" });
    expect(billingChangeFor(config, event("customer.subscription.updated", sub("unpaid")))).toEqual({ kind: "plan", subscriptionId: "sub_1", plan: "free", ended: true });
    expect(billingChangeFor(config, event("customer.subscription.deleted", sub("active")))).toMatchObject({ plan: "free", ended: true });
    expect(billingChangeFor(config, event("customer.subscription.updated", sub("incomplete")))).toEqual({ kind: "ignore" });
    expect(billingChangeFor(config, event("customer.subscription.updated", sub("active", "price_unknown")))).toEqual({ kind: "ignore" });
    expect(billingChangeFor(config, event("customer.subscription.updated", { status: "active" }))).toEqual({ kind: "ignore" });
    expect(billingChangeFor(config, event("customer.subscription.updated", { id: "sub_1", status: "active" }))).toEqual({ kind: "ignore" });
    expect(billingChangeFor(config, event("invoice.paid", {}))).toEqual({ kind: "ignore" });
    expect(planForPrice(config, "price_p")).toBe("pro");
    expect(planForPrice(config, "")).toBeNull();
  });

  it("parses signature headers strictly", () => {
    const v1 = "a".repeat(64);
    expect(parseSignatureHeader(`t=123,v1=${v1}`)).toEqual({ timestamp: "123", signatures: [v1] });
    expect(parseSignatureHeader(`t=123,v1=${v1},v0=zz`)).toEqual({ timestamp: "123", signatures: [v1] });
    for (const bad of [null, "", "t=123", `v1=${v1}`, "t=1,v1=short", `t=x,v1=${v1}`, "t=1,v1=" + "a".repeat(2000)]) {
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
      return Response.json({ id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1", livemode: false });
    }) as typeof fetch;
    return { requests, fetcher };
  }
  const input = { accountId: "acct_aaaaaaaaaaaaaaaa", stripeCustomerId: null, email: "a@b.co", plan: "pro", successUrl: "https://example.com/ok", cancelUrl: "https://example.com/no" };

  it("creates a customer and a subscription session tagged with the account and plan", async () => {
    const { requests, fetcher } = fakeStripe();
    const session = await createCheckoutSession(config, input, fetcher);
    expect(session).toEqual({ url: "https://checkout.stripe.com/c/pay/cs_test_1", sessionId: "cs_test_1", customerId: "cus_123", plan: "pro", priceId: "price_p" });
    expect(requests).toHaveLength(2);
    expect(requests[0].headers.get("Authorization")).toBe("Bearer sk_test_abc123");
    expect(requests[0].headers.get("Idempotency-Key")).toBe("customer-acct_aaaaaaaaaaaaaaaa");
    const form = new URLSearchParams(requests[1].body);
    expect(form.get("mode")).toBe("subscription");
    expect(form.get("line_items[0][price]")).toBe("price_p");
    expect(form.get("client_reference_id")).toBe("acct_aaaaaaaaaaaaaaaa");
    expect(form.get("metadata[plan]")).toBe("pro");
  });

  it("reuses an existing customer", async () => {
    const { requests, fetcher } = fakeStripe();
    await createCheckoutSession(config, { ...input, stripeCustomerId: "cus_9" }, fetcher);
    expect(requests).toHaveLength(1);
    expect(new URLSearchParams(requests[0].body).get("customer")).toBe("cus_9");
  });

  it("refuses live keys, unknown or unpriced plans, non-https URLs, upstream errors and live objects", async () => {
    const { fetcher } = fakeStripe();
    await expect(createCheckoutSession({ ...config, secretKey: "sk_live_x" }, input, fetcher)).rejects.toMatchObject({ code: "billing_unavailable" });
    await expect(createCheckoutSession(config, { ...input, plan: "internal" }, fetcher)).rejects.toMatchObject({ code: "invalid_plan" });
    await expect(createCheckoutSession(config, { ...input, plan: "business" }, fetcher)).rejects.toMatchObject({ code: "billing_unavailable" });
    await expect(createCheckoutSession(config, { ...input, successUrl: "http://example.com" }, fetcher)).rejects.toMatchObject({ code: "invalid_request" });
    await expect(createCheckoutSession(config, { ...input, cancelUrl: "not a url" }, fetcher)).rejects.toMatchObject({ code: "invalid_request" });
    await expect(createCheckoutSession(config, { ...input, cancelUrl: 5 }, fetcher)).rejects.toMatchObject({ code: "invalid_request" });
    const failing = (async () => Response.json({ error: {} }, { status: 400 })) as unknown as typeof fetch;
    await expect(createCheckoutSession(config, input, failing)).rejects.toMatchObject({ code: "billing_upstream_error" });
    const live = (async () => Response.json({ id: "cus_1", livemode: true })) as unknown as typeof fetch;
    await expect(createCheckoutSession(config, input, live)).rejects.toMatchObject({ code: "billing_unavailable" });
  });

  it("returns 503 billing_unavailable from the API when no Stripe key is configured", async () => {
    const account = await createAccount();
    const response = await call("/v1/billing/checkout", { key: account.key, method: "POST", body: JSON.stringify({ plan: "pro" }) });
    expect(response.status).toBe(503);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("billing_unavailable");
  });
});

describe("POST /v1/billing/webhook", () => {
  let created = 1_800_000_000;
  const evt = (type: string, object: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    id: `evt_${crypto.randomUUID()}`,
    type,
    livemode: false,
    created: created++,
    data: { object },
    ...extra,
  });
  async function plan(accountId: string): Promise<{ plan: string; billing: { customerLinked: boolean; subscriptionActive: boolean } }> {
    return ((await (await admin(`/v1/admin/accounts/${accountId}`)).json()) as { account: { plan: string; billing: { customerLinked: boolean; subscriptionActive: boolean } } }).account;
  }
  /** A session as if POST /v1/billing/checkout had created it. */
  async function session(accountId: string, sessionPlan = "pro") {
    const id = `cs_test_${crypto.randomUUID().slice(0, 12)}`;
    await env.DB.prepare("INSERT INTO checkout_sessions (id, account_id, plan, price_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(id, accountId, sessionPlan, `price_test_${sessionPlan}`, new Date().toISOString()).run();
    return id;
  }
  const completed = (sessionId: string, customer: string, subscription: string, payment_status = "paid") =>
    evt("checkout.session.completed", { id: sessionId, mode: "subscription", payment_status, customer, subscription });
  const ids = () => ({ customer: `cus_${crypto.randomUUID().slice(0, 8)}`, subscription: `sub_${crypto.randomUUID().slice(0, 8)}` });

  it("rejects missing or malformed signatures before reading the body, and bad payloads", async () => {
    const unsigned = await call("/v1/billing/webhook", { method: "POST", body: "x".repeat(10) });
    expect(unsigned.status).toBe(400);
    expect((await sendEvent({ id: "evt_bad" }, `t=1,v1=${"0".repeat(64)}`)).status).toBe(400);
    const notJson = "not json";
    expect((await call("/v1/billing/webhook", { method: "POST", body: notJson, headers: { "Stripe-Signature": await sign(notJson) } })).status).toBe(400);
    expect((await sendEvent({ id: 5, type: "x", created: 1, data: { object: {} } })).status).toBe(400);
    expect((await sendEvent({ id: "evt_x", type: "x", data: { object: {} } })).status).toBe(400);
    expect((await sendEvent({ id: "evt_x", type: "x", created: 1, data: { object: null } })).status).toBe(400);
  });

  it("rejects oversized payloads with 413 while streaming", async () => {
    const big = "x".repeat(300 * 1024);
    const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(big)); controller.close(); } });
    const response = await call("/v1/billing/webhook", { method: "POST", body: stream, headers: { "Stripe-Signature": await sign("{}") }, duplex: "half" } as RequestInit);
    expect(response.status).toBe(413);
  });

  it("acknowledges but never applies live-mode events", async () => {
    const account = await createAccount();
    const { customer, subscription } = ids();
    const response = await sendEvent({ ...completed(await session(account.accountId), customer, subscription), livemode: true });
    expect(await response.json()).toEqual({ received: true, applied: false, reason: "live_mode_disabled" });
    expect((await plan(account.accountId)).plan).toBe("free");
  });

  it("upgrades on a paid session we created, applies each event once, follows plan changes and downgrades on cancel", async () => {
    const account = await createAccount({ requestsPerMinute: null });
    const { customer, subscription } = ids();
    const done = completed(await session(account.accountId, "pro"), customer, subscription);
    expect(await (await sendEvent(done)).json()).toEqual({ received: true, applied: true });
    expect(await (await sendEvent(done)).json()).toEqual({ received: true, applied: false, reason: "duplicate" });
    expect(await plan(account.accountId)).toMatchObject({ plan: "pro", billing: { customerLinked: true, subscriptionActive: true } });
    const usage = (await (await call("/v1/usage", { key: account.key })).json()) as { quota: { limit: number } };
    expect(usage.quota.limit).toBe(2_000_000);

    const changed = evt("customer.subscription.updated", { id: subscription, status: "active", items: { data: [{ price: { id: "price_test_starter" } }] } });
    expect(await (await sendEvent(changed)).json()).toEqual({ received: true, applied: true });
    expect((await plan(account.accountId)).plan).toBe("starter");

    const deleted = evt("customer.subscription.deleted", { id: subscription, status: "canceled" });
    expect(await (await sendEvent(deleted)).json()).toEqual({ received: true, applied: true });
    expect(await plan(account.accountId)).toMatchObject({ plan: "free", billing: { subscriptionActive: false } });
  });

  it("waits for payment: an unpaid completion is ignored and async success applies", async () => {
    const account = await createAccount();
    const { customer, subscription } = ids();
    const sessionId = await session(account.accountId, "starter");
    expect(await (await sendEvent(completed(sessionId, customer, subscription, "unpaid"))).json()).toEqual({ received: true, applied: false });
    expect((await plan(account.accountId)).plan).toBe("free");
    const succeeded = evt("checkout.session.async_payment_succeeded", { id: sessionId, mode: "subscription", payment_status: "paid", customer, subscription });
    expect(await (await sendEvent(succeeded)).json()).toEqual({ received: true, applied: true });
    expect((await plan(account.accountId)).plan).toBe("starter");
  });

  it("ignores sessions this deployment did not create, even with our account id in them", async () => {
    const account = await createAccount();
    const { customer, subscription } = ids();
    const foreign = evt("checkout.session.completed", { id: "cs_foreign", mode: "subscription", payment_status: "paid", customer, subscription, client_reference_id: account.accountId, metadata: { account_id: account.accountId, plan: "business" } });
    expect(await (await sendEvent(foreign)).json()).toEqual({ received: true, applied: false, reason: "unknown_session" });
    expect((await plan(account.accountId)).plan).toBe("free");
  });

  it("never lets an old subscription's events change the current plan", async () => {
    const account = await createAccount();
    const first = ids();
    await sendEvent(completed(await session(account.accountId, "starter"), first.customer, first.subscription));
    const second = { customer: first.customer, subscription: `sub_${crypto.randomUUID().slice(0, 8)}` };
    await sendEvent(completed(await session(account.accountId, "pro"), second.customer, second.subscription));
    expect((await plan(account.accountId)).plan).toBe("pro");
    const staleCancel = evt("customer.subscription.deleted", { id: first.subscription, status: "canceled" });
    expect(await (await sendEvent(staleCancel)).json()).toEqual({ received: true, applied: false, reason: "not_current_subscription" });
    expect((await plan(account.accountId)).plan).toBe("pro");
  });

  it("ignores events older than the last one applied", async () => {
    const account = await createAccount();
    const { customer, subscription } = ids();
    const older = evt("customer.subscription.updated", { id: subscription, status: "active", items: { data: [{ price: { id: "price_test_starter" } }] } });
    await sendEvent(completed(await session(account.accountId, "pro"), customer, subscription));
    expect(await (await sendEvent(older)).json()).toEqual({ received: true, applied: false });
    expect((await plan(account.accountId)).plan).toBe("pro");
  });

  it("ignores unrelated events and unknown subscriptions", async () => {
    expect(await (await sendEvent(evt("invoice.paid", {}))).json()).toEqual({ received: true, applied: false });
    expect(await (await sendEvent(evt("customer.subscription.deleted", { id: "sub_nobody" }))).json()).toEqual({ received: true, applied: false, reason: "not_current_subscription" });
  });

  it("never changes the internal account's plan", async () => {
    const account = await createAccount({ plan: "internal" });
    const { customer, subscription } = ids();
    expect(await (await sendEvent(completed(await session(account.accountId), customer, subscription))).json()).toEqual({ received: true, applied: false });
    await env.DB.prepare("UPDATE accounts SET stripe_subscription_id = ? WHERE id = ?").bind(subscription, account.accountId).run();
    expect(await (await sendEvent(evt("customer.subscription.deleted", { id: subscription }))).json()).toEqual({ received: true, applied: false });
    expect((await plan(account.accountId)).plan).toBe("internal");
  });

  it("records nothing when the change fails, so Stripe's retry applies it", async () => {
    const holder = await createAccount();
    const account = await createAccount();
    const { customer, subscription } = ids();
    // Another account already holds this subscription id: the UNIQUE constraint fails the batch.
    await env.DB.prepare("UPDATE accounts SET stripe_subscription_id = ? WHERE id = ?").bind(subscription, holder.accountId).run();
    const event = completed(await session(account.accountId), customer, subscription);
    expect((await sendEvent(event)).status).toBe(500);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM billing_events WHERE id = ?").bind(event.id).first("n")).toBe(0);
    await env.DB.prepare("UPDATE accounts SET stripe_subscription_id = NULL WHERE id = ?").bind(holder.accountId).run();
    expect(await (await sendEvent(event)).json()).toEqual({ received: true, applied: true });
  });

  it("applies the change even if the limiter sync fails, and the limiter heals from the revision", async () => {
    const account = await createAccount();
    const { customer, subscription } = ids();
    const event = completed(await session(account.accountId), customer, subscription);
    const payload = JSON.stringify(event);
    const worker = (await import("../src/index")).default;
    const { createExecutionContext } = await import("cloudflare:test");
    const brokenLimiter = { idFromName: () => ({}), get: () => ({ configure: () => Promise.reject(new Error("down")) }) } as unknown as typeof env.LIMITER;
    const response = await worker.fetch(new Request("https://game-data-api.test/v1/billing/webhook", { method: "POST", body: payload, headers: { "Stripe-Signature": await sign(payload) } }), { ...env, LIMITER: brokenLimiter }, createExecutionContext());
    expect(await response.json()).toEqual({ received: true, applied: true });
    // The next request carries revision 2 from D1 and the limiter adopts the pro limits.
    const usage = (await (await call("/v1/usage", { key: account.key })).json()) as { quota: { limit: number } };
    expect(usage.quota.limit).toBe(2_000_000);
  });

  it("returns 503 when no webhook secret is configured", async () => {
    const worker = (await import("../src/index")).default;
    const { createExecutionContext } = await import("cloudflare:test");
    const response = await worker.fetch(new Request("https://game-data-api.test/v1/billing/webhook", { method: "POST", body: "{}" }), { ...env, STRIPE_WEBHOOK_SECRET: undefined }, createExecutionContext());
    expect(response.status).toBe(503);
  });
});
