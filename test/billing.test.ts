import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  assertTestModeKey,
  billingChangeFor,
  checkoutEnabled,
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
  it("maps events to account changes", () => {
    const event = (type: string, object: Record<string, unknown>) => ({ id: "evt", type, livemode: false, data: { object } });
    expect(billingChangeFor(config, event("checkout.session.completed", { client_reference_id: "acct_x", customer: "cus_1", subscription: "sub_1", metadata: { plan: "pro" } }))).toEqual({
      kind: "link", accountId: "acct_x", customerId: "cus_1", subscriptionId: "sub_1", plan: "pro",
    });
    expect(billingChangeFor(config, event("checkout.session.completed", { customer: "cus_1", metadata: { plan: "gold", account_id: "acct_x" } }))).toEqual({ kind: "ignore" });
    expect(billingChangeFor(config, event("customer.subscription.updated", { id: "sub_1", customer: "cus_1", status: "active", items: { data: [{ price: { id: "price_s" } }] } }))).toEqual({
      kind: "plan", subscriptionId: "sub_1", customerId: "cus_1", plan: "starter",
    });
    expect(billingChangeFor(config, event("customer.subscription.updated", { id: "sub_1", customer: "cus_1", status: "unpaid" }))).toMatchObject({ plan: "free" });
    expect(billingChangeFor(config, event("customer.subscription.deleted", { id: "sub_1", customer: "cus_1", status: "active" }))).toMatchObject({ plan: "free" });
    expect(billingChangeFor(config, event("customer.subscription.updated", { id: "sub_1", customer: "cus_1", status: "active", items: { data: [{ price: { id: "price_unknown" } }] } }))).toEqual({ kind: "ignore" });
    expect(billingChangeFor(config, event("customer.subscription.updated", { customer: "cus_1" }))).toEqual({ kind: "ignore" });
    expect(billingChangeFor(config, event("invoice.paid", {}))).toEqual({ kind: "ignore" });
    expect(planForPrice(config, "price_p")).toBe("pro");
    expect(planForPrice(config, "")).toBeNull();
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
    expect(session).toEqual({ url: "https://checkout.stripe.com/c/pay/cs_test_1", sessionId: "cs_test_1", customerId: "cus_123" });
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
  it("rejects bad signatures and malformed events", async () => {
    expect((await sendEvent({ id: "evt_bad" }, "t=1,v1=00")).status).toBe(400);
    const notJson = "not json";
    const r1 = await call("/v1/billing/webhook", { method: "POST", body: notJson, headers: { "Stripe-Signature": await sign(notJson) } });
    expect(r1.status).toBe(400);
    expect((await sendEvent({ id: 5, type: "x" })).status).toBe(400);
  });

  it("acknowledges but never applies live-mode events", async () => {
    const account = await createAccount();
    const response = await sendEvent({ id: "evt_live_1", type: "checkout.session.completed", livemode: true, data: { object: { client_reference_id: account.accountId, customer: "cus_live", metadata: { plan: "pro" } } } });
    expect(await response.json()).toEqual({ received: true, applied: false, reason: "live_mode_disabled" });
    const read = (await (await admin(`/v1/admin/accounts/${account.accountId}`)).json()) as { account: { plan: string } };
    expect(read.account.plan).toBe("free");
  });

  it("upgrades on checkout completion, applies each event once, and downgrades on cancel", async () => {
    const account = await createAccount({ requestsPerMinute: null });
    const customer = `cus_${crypto.randomUUID().slice(0, 8)}`;
    const subscription = `sub_${crypto.randomUUID().slice(0, 8)}`;
    const completed = { id: `evt_${crypto.randomUUID()}`, type: "checkout.session.completed", livemode: false, data: { object: { client_reference_id: account.accountId, customer, subscription, metadata: { plan: "pro" } } } };
    expect(await (await sendEvent(completed)).json()).toEqual({ received: true, applied: true });
    expect(await (await sendEvent(completed)).json()).toEqual({ received: true, applied: false, reason: "duplicate" });

    let read = (await (await admin(`/v1/admin/accounts/${account.accountId}`)).json()) as { account: { plan: string; billing: { customerLinked: boolean; subscriptionActive: boolean } } };
    expect(read.account).toMatchObject({ plan: "pro", billing: { customerLinked: true, subscriptionActive: true } });
    const usage = (await (await call("/v1/usage", { key: account.key })).json()) as { quota: { limit: number } };
    expect(usage.quota.limit).toBe(2_000_000);

    const changed = { id: `evt_${crypto.randomUUID()}`, type: "customer.subscription.updated", livemode: false, data: { object: { id: subscription, customer, status: "active", items: { data: [{ price: { id: "price_test_starter" } }] } } } };
    expect(await (await sendEvent(changed)).json()).toEqual({ received: true, applied: true });
    read = (await (await admin(`/v1/admin/accounts/${account.accountId}`)).json()) as typeof read;
    expect(read.account.plan).toBe("starter");

    const deleted = { id: `evt_${crypto.randomUUID()}`, type: "customer.subscription.deleted", livemode: false, data: { object: { id: subscription, customer, status: "canceled" } } };
    expect(await (await sendEvent(deleted)).json()).toEqual({ received: true, applied: true });
    read = (await (await admin(`/v1/admin/accounts/${account.accountId}`)).json()) as typeof read;
    expect(read.account).toMatchObject({ plan: "free", billing: { subscriptionActive: false } });
  });

  it("ignores unrelated events and unknown customers", async () => {
    expect(await (await sendEvent({ id: `evt_${crypto.randomUUID()}`, type: "invoice.paid", livemode: false, data: { object: {} } })).json()).toEqual({ received: true, applied: false });
    const orphan = { id: `evt_${crypto.randomUUID()}`, type: "customer.subscription.deleted", livemode: false, data: { object: { id: "sub_x", customer: "cus_nobody" } } };
    expect(await (await sendEvent(orphan)).json()).toEqual({ received: true, applied: false });
  });

  it("never changes the internal account's plan from a webhook", async () => {
    const account = await createAccount({ plan: "internal" });
    const customer = `cus_${crypto.randomUUID().slice(0, 8)}`;
    await env.DB.prepare("UPDATE accounts SET stripe_customer_id = ? WHERE id = ?").bind(customer, account.accountId).run();
    await sendEvent({ id: `evt_${crypto.randomUUID()}`, type: "customer.subscription.deleted", livemode: false, data: { object: { id: "sub_i", customer } } });
    const read = (await (await admin(`/v1/admin/accounts/${account.accountId}`)).json()) as { account: { plan: string } };
    expect(read.account.plan).toBe("internal");
  });

  it("releases the event claim when applying fails, so Stripe's retry can apply it", async () => {
    const account = await createAccount();
    const event = { id: `evt_${crypto.randomUUID()}`, type: "checkout.session.completed", livemode: false, data: { object: { client_reference_id: account.accountId, customer: "cus_fail", subscription: "sub_fail", metadata: { plan: "pro" } } } };
    const worker = (await import("../src/index")).default;
    const { createExecutionContext } = await import("cloudflare:test");
    const payload = JSON.stringify(event);
    const brokenLimiter = { idFromName: () => ({}), get: () => ({ configure: () => Promise.reject(new Error("down")) }) } as unknown as typeof env.LIMITER;
    const failed = await worker.fetch(new Request("https://game-data-api.test/v1/billing/webhook", { method: "POST", body: payload, headers: { "Stripe-Signature": await sign(payload) } }), { ...env, LIMITER: brokenLimiter }, createExecutionContext());
    expect(failed.status).toBe(500);
    expect(await (await sendEvent(event)).json()).toEqual({ received: true, applied: true });
  });

  it("returns 503 when no webhook secret is configured", async () => {
    const worker = (await import("../src/index")).default;
    const { createExecutionContext } = await import("cloudflare:test");
    const response = await worker.fetch(new Request("https://game-data-api.test/v1/billing/webhook", { method: "POST", body: "{}" }), { ...env, STRIPE_WEBHOOK_SECRET: undefined }, createExecutionContext());
    expect(response.status).toBe(503);
  });
});
