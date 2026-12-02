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

/** The HTTP client for Stripe calls. Tests replace `fetch` to stand in for Stripe's API. */
const STRIPE_TIMEOUT_MS = 5_000;

export const stripeHttp: { fetch: typeof fetch } = { fetch: (input, init) => fetch(input, init) };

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
  fetcher: typeof fetch = stripeHttp.fetch,
): Promise<{ url: string; sessionId: string; customerId: string; plan: PlanId; priceId: string }> {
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
  return { url: String(session.url), sessionId: String(session.id), customerId, plan: input.plan, priceId: price };
}

const SIGNATURE_TOLERANCE_SECONDS = 300;

/** Verifies a `Stripe-Signature` header (v1 scheme, HMAC-SHA256 over `${t}.${payload}`). */
export async function verifyStripeSignature(
  payload: string,
  header: string | null,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  const parsed = parseSignatureHeader(header);
  if (!parsed) return false;
  const { timestamp, signatures } = parsed;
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
  /** Unix seconds. Used to ignore events older than the last one applied to an account. */
  created: number;
  data: { object: Record<string, unknown> };
}

export type BillingChange =
  /** A paid Checkout session we created: link its customer and subscription, set its plan. */
  | { kind: "link"; sessionId: string; customerId: string; subscriptionId: string }
  /** Some change to a subscription: re-read it and apply its current state to the account whose current subscription it is. */
  | { kind: "plan"; subscriptionId: string }
  | { kind: "ignore" };

const ENDED_STATUSES = new Set(["canceled", "unpaid", "incomplete_expired"]);
const PAID_CHECKOUT = new Set(["paid", "no_payment_required"]);

/** Turns a verified Stripe event into the account change it implies. Pure. */
export function billingChangeFor(config: BillingConfig, event: StripeEvent): BillingChange {
  const object = event.data.object;
  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    if (
      typeof object.id !== "string" ||
      object.mode !== "subscription" ||
      !PAID_CHECKOUT.has(String(object.payment_status)) ||
      typeof object.customer !== "string" ||
      typeof object.subscription !== "string"
    ) {
      // Unpaid or async-pending sessions wait for async_payment_succeeded.
      return { kind: "ignore" };
    }
    return { kind: "link", sessionId: object.id, customerId: object.customer, subscriptionId: object.subscription };
  }
  if (event.type.startsWith("customer.subscription.")) {
    if (typeof object.id !== "string") return { kind: "ignore" };
    return { kind: "plan", subscriptionId: object.id };
  }
  return { kind: "ignore" };
}

/** Parses the `t=` and `v1=` parts of a Stripe-Signature header, or null if malformed. */
export function parseSignatureHeader(header: string | null): { timestamp: string; signatures: string[] } | null {
  if (!header || header.length > 1024) return null;
  let timestamp = "";
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [name, value] = part.split("=", 2);
    if (name === "t") timestamp = value ?? "";
    else if (name === "v1" && value && /^[0-9a-f]{64}$/.test(value)) signatures.push(value);
  }
  if (!/^\d{1,12}$/.test(timestamp) || signatures.length === 0) return null;
  return { timestamp, signatures };
}

export interface SubscriptionState {
  id: string;
  customer: string;
  status: string;
  priceId: string | null;
}

/** Reads a subscription's current state from Stripe (test mode only). */
export async function fetchSubscription(
  config: BillingConfig,
  subscriptionId: string,
  fetcher: typeof fetch = stripeHttp.fetch,
): Promise<SubscriptionState> {
  const secretKey = config.secretKey;
  if (!secretKey || !/^sub_[A-Za-z0-9]+$/.test(subscriptionId)) {
    throw new HttpError(503, "billing_unavailable", "Billing is not available in this environment");
  }
  assertTestModeKey(secretKey);
  const upstream = () => new HttpError(502, "billing_upstream_error", "The payment provider could not be reached");
  let body: Record<string, unknown>;
  try {
    const response = await fetcher(`https://api.stripe.com/v1/subscriptions/${subscriptionId}`, {
      headers: { Authorization: `Bearer ${secretKey}` },
      signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
    });
    if (!response.ok) throw upstream();
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    // Timeouts, connection errors, bad JSON and HTTP errors are all retryable for Stripe.
    throw upstream();
  }
  if (body.livemode !== false || typeof body.customer !== "string" || typeof body.status !== "string") {
    throw new HttpError(502, "billing_upstream_error", "Unexpected subscription from the payment provider");
  }
  const items = (body.items as { data?: { price?: { id?: string } }[] } | undefined)?.data ?? [];
  return { id: subscriptionId, customer: body.customer, status: body.status, priceId: items[0]?.price?.id ?? null };
}

/**
 * The access a subscription's *current* state grants. Webhooks only say which
 * subscription changed; access always follows this, so delivery order does not matter.
 * Returns null when the state grants nothing new (e.g. incomplete) and changes nothing.
 */
export function accessFor(config: BillingConfig, subscription: SubscriptionState): { plan: PlanId; ended: boolean } | null {
  if (ENDED_STATUSES.has(subscription.status)) return { plan: "free", ended: true };
  if (subscription.status !== "active" && subscription.status !== "trialing" && subscription.status !== "past_due") return null;
  const plan = planForPrice(config, subscription.priceId ?? "");
  return plan ? { plan, ended: false } : null;
}
