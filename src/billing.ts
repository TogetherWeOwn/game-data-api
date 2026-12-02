import { HttpError } from "./http";
import { timingSafeEqualText } from "./keys";
import { isPlanId, PLANS, type PlanId } from "./plans";

/**
 * Stripe billing, TEST MODE ONLY. Live keys, live webhook events and live prices are
 * refused in code: turning on real charges is an owner decision and needs a code change.
 */

export interface BillingConfig {
  secretKey?: string;
  webhookSecret?: string;
  prices: Partial<Record<PlanId, string>>;
}

export function assertTestModeKey(secretKey: string): void {
  if (!/^(sk|rk)_test_[A-Za-z0-9]+$/.test(secretKey)) {
    throw new HttpError(503, "billing_unavailable", "Billing is not available in this environment");
  }
}

export function checkoutEnabled(config: BillingConfig): boolean {
  if (!config.secretKey) return false;
  try {
    assertTestModeKey(config.secretKey);
    return true;
  } catch {
    return false;
  }
}

/** Maps a Stripe price id back to a plan, using only configured prices. */
export function planForPrice(config: BillingConfig, priceId: string): PlanId | null {
  for (const [plan, price] of Object.entries(config.prices)) {
    if (price && price === priceId && isPlanId(plan)) return plan;
  }
  return null;
}

async function stripeRequest(
  config: BillingConfig,
  path: string,
  form: Record<string, string>,
  idempotencyKey: string,
  fetcher: typeof fetch,
): Promise<Record<string, unknown>> {
  const secretKey = config.secretKey;
  if (!secretKey) throw new HttpError(503, "billing_unavailable", "Billing is not available in this environment");
  assertTestModeKey(secretKey);
  const response = await fetcher(`https://api.stripe.com/v1/${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "Idempotency-Key": idempotencyKey,
    },
    body: new URLSearchParams(form),
  });
  const body = (await response.json()) as Record<string, unknown>;
  if (!response.ok) {
    throw new HttpError(502, "billing_upstream_error", "The payment provider rejected the request");
  }
  if (body.livemode === true) {
    // Defence in depth: a test key never yields live objects.
    throw new HttpError(503, "billing_unavailable", "Live billing is disabled");
  }
  return body;
}

function httpsUrl(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length > 2048) {
    throw new HttpError(400, "invalid_request", `${field} must be an https URL`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HttpError(400, "invalid_request", `${field} must be an https URL`);
  }
  if (url.protocol !== "https:") throw new HttpError(400, "invalid_request", `${field} must be an https URL`);
  return url.toString();
}

export interface CheckoutInput {
  accountId: string;
  stripeCustomerId: string | null;
  email: string | null;
  plan: unknown;
  successUrl: unknown;
  cancelUrl: unknown;
}

export async function createCheckoutSession(
  config: BillingConfig,
  input: CheckoutInput,
  fetcher: typeof fetch = fetch,
): Promise<{ url: string; sessionId: string; customerId: string }> {
  if (!checkoutEnabled(config)) {
    throw new HttpError(503, "billing_unavailable", "Billing is not available in this environment");
  }
  if (!isPlanId(input.plan) || !PLANS[input.plan].purchasable) {
    throw new HttpError(400, "invalid_plan", "plan must be one of: starter, pro, business");
  }
  const price = config.prices[input.plan];
  if (!price) throw new HttpError(503, "billing_unavailable", `The ${input.plan} plan has no price yet`);
  const successUrl = httpsUrl(input.successUrl, "successUrl");
  const cancelUrl = httpsUrl(input.cancelUrl, "cancelUrl");

  let customerId = input.stripeCustomerId;
  if (!customerId) {
    const customer = await stripeRequest(
      config,
      "customers",
      { ...(input.email ? { email: input.email } : {}), "metadata[account_id]": input.accountId },
      `customer-${input.accountId}`,
      fetcher,
    );
    customerId = String(customer.id);
  }
  const session = await stripeRequest(
    config,
    "checkout/sessions",
    {
      mode: "subscription",
      customer: customerId,
      client_reference_id: input.accountId,
      "line_items[0][price]": price,
      "line_items[0][quantity]": "1",
      success_url: successUrl,
      cancel_url: cancelUrl,
      "metadata[account_id]": input.accountId,
      "metadata[plan]": input.plan,
      "subscription_data[metadata][account_id]": input.accountId,
      "subscription_data[metadata][plan]": input.plan,
    },
    crypto.randomUUID(),
    fetcher,
  );
  return { url: String(session.url), sessionId: String(session.id), customerId };
}

const SIGNATURE_TOLERANCE_SECONDS = 300;

/** Verifies a `Stripe-Signature` header (v1 scheme, HMAC-SHA256 over `${t}.${payload}`). */
export async function verifyStripeSignature(
  payload: string,
  header: string | null,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!header) return false;
  let timestamp = "";
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [name, value] = part.split("=", 2);
    if (name === "t") timestamp = value ?? "";
    else if (name === "v1" && value) signatures.push(value);
  }
  if (!/^\d{1,12}$/.test(timestamp) || signatures.length === 0) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${payload}`));
  const expected = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  let valid = false;
  for (const signature of signatures) {
    if (timingSafeEqualText(expected, signature)) valid = true;
  }
  return valid;
}

export interface StripeEvent {
  id: string;
  type: string;
  livemode: boolean;
  data: { object: Record<string, unknown> };
}

export type BillingChange =
  | { kind: "link"; accountId: string; customerId: string; subscriptionId: string | null; plan: PlanId }
  | { kind: "plan"; subscriptionId: string; customerId: string; plan: PlanId }
  | { kind: "ignore" };

const ENDED_STATUSES = new Set(["canceled", "unpaid", "incomplete_expired"]);

/** Turns a verified Stripe event into the account change it implies. Pure. */
export function billingChangeFor(config: BillingConfig, event: StripeEvent): BillingChange {
  const object = event.data.object;
  if (event.type === "checkout.session.completed") {
    const metadata = (object.metadata ?? {}) as Record<string, unknown>;
    const accountId = String(object.client_reference_id ?? metadata.account_id ?? "");
    const plan = metadata.plan;
    if (!accountId || !isPlanId(plan) || typeof object.customer !== "string") return { kind: "ignore" };
    return {
      kind: "link",
      accountId,
      customerId: object.customer,
      subscriptionId: typeof object.subscription === "string" ? object.subscription : null,
      plan,
    };
  }
  if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
    if (typeof object.id !== "string" || typeof object.customer !== "string") return { kind: "ignore" };
    const status = String(object.status ?? "");
    if (event.type === "customer.subscription.deleted" || ENDED_STATUSES.has(status)) {
      return { kind: "plan", subscriptionId: object.id, customerId: object.customer, plan: "free" };
    }
    const items = (object.items as { data?: { price?: { id?: string } }[] } | undefined)?.data ?? [];
    const plan = planForPrice(config, items[0]?.price?.id ?? "");
    if (!plan) return { kind: "ignore" };
    return { kind: "plan", subscriptionId: object.id, customerId: object.customer, plan };
  }
  return { kind: "ignore" };
}
