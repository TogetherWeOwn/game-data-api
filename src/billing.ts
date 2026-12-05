import { HttpError } from "./http";
import { sha256Hex, timingSafeEqualText } from "./keys";
import type { WorkerEnv } from "./env";
import { isPlanId, PLANS, type PlanId } from "./plans";

/**
 * Stripe billing. Each environment has exactly one Stripe mode, like its API keys:
 * test (`sk_test_`/`rk_test_`) on local and staging, live (`sk_live_`/`rk_live_`) on
 * production (KEY_ENV=live). A key of the other mode is refused, so billing state never
 * crosses modes. Every Stripe object and webhook event must match the mode. Turning on
 * live billing is only setting production's live secrets (key, webhook secret, prices).
 */

export type StripeMode = "test" | "live";

export interface BillingConfig {
  secretKey?: string;
  webhookSecret?: string;
  portalConfiguration?: string;
  upgradeConfiguration?: string;
  prices: Partial<Record<PlanId, string>>;
  /** The only mode this environment accepts: `live` on production, else `test`. */
  mode?: StripeMode;
  /** False when the deploy switched billing off (BILLING): no new Stripe sessions. */
  checkout?: boolean;
}

/** The HTTP client for Stripe calls. Tests replace `fetch` to stand in for Stripe's API. */
const STRIPE_TIMEOUT_MS = 5_000;

export const stripeHttp: { fetch: typeof fetch } = { fetch: (input, init) => fetch(input, init) };

export function billingConfig(env: WorkerEnv): BillingConfig {
  return {
    mode: env.KEY_ENV === "live" ? "live" : "test",
    // Every deploy sets BILLING explicitly (scripts/ci-deploy.sh): Wrangler keeps secrets a
    // deploy leaves out, so removing the Stripe secrets alone would not close Checkout.
    // Off closes new Checkout and portal sessions. Webhooks keep settling sessions already open and the
    // subscriptions already sold, for as long as the secrets remain.
    checkout: env.BILLING === "on",
    secretKey: env.STRIPE_SECRET_KEY,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET,
    portalConfiguration: env.STRIPE_PORTAL_CONFIGURATION,
    upgradeConfiguration: env.STRIPE_UPGRADE_CONFIGURATION,
    prices: { starter: env.STRIPE_PRICE_STARTER, pro: env.STRIPE_PRICE_PRO, business: env.STRIPE_PRICE_BUSINESS },
  };
}

/** The key's mode, or null when the key is malformed or not this environment's mode. */
export function stripeMode(config: Pick<BillingConfig, "secretKey" | "mode">): StripeMode | null {
  const match = /^(?:sk|rk)_(test|live)_[A-Za-z0-9]+$/.exec(config.secretKey ?? "");
  if (!match || match[1] !== (config.mode ?? "test")) return null;
  return match[1] as StripeMode;
}

function requireMode(config: BillingConfig): StripeMode {
  const mode = stripeMode(config);
  if (!mode) throw new HttpError(503, "billing_unavailable", "Billing is not available in this environment");
  return mode;
}

/** Checkout opens only when payments can also be fulfilled: a key and a webhook secret. */
export function checkoutEnabled(config: BillingConfig): boolean {
  return config.checkout !== false && stripeMode(config) !== null && /^whsec_[A-Za-z0-9_]+$/.test(config.webhookSecret ?? "");
}

export function billingPortalEnabled(config: BillingConfig): boolean {
  return checkoutEnabled(config) && /^bpc_[A-Za-z0-9]+$/.test(config.portalConfiguration ?? "");
}

type PortalFeatures = {
  customer_update?: { enabled?: boolean };
  payment_method_update?: { enabled?: boolean };
  subscription_cancel?: { enabled?: boolean; mode?: string; proration_behavior?: string };
  subscription_pause?: { enabled?: boolean };
  subscription_update?: { enabled?: boolean; default_allowed_updates?: string[]; proration_behavior?: string; products?: { prices?: string[] }[] };
};
type PortalConfiguration = {
  id?: unknown;
  livemode?: unknown;
  active?: unknown;
  features?: PortalFeatures;
  login_page?: { enabled?: boolean };
};

const portalUnavailable = () => new HttpError(503, "billing_unavailable", "Billing management is unavailable. Try again later or contact us.");

async function portalFeatures(config: BillingConfig, configuration: string, expandProducts = false): Promise<PortalFeatures> {
  let portalConfig: PortalConfiguration | null;
  const url = new URL(`https://api.stripe.com/v1/billing_portal/configurations/${configuration}`);
  // Stripe omits the allowed products on an unexpanded response.
  if (expandProducts) url.searchParams.append("expand[]", "features.subscription_update.products");
  try {
    const response = await stripeHttp.fetch(url.href, {
      headers: { Authorization: `Bearer ${config.secretKey}` },
      signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
    });
    portalConfig = response.ok ? await response.json() as typeof portalConfig : null;
  } catch {
    throw portalUnavailable();
  }
  if (portalConfig?.id !== configuration || portalConfig.livemode !== (config.mode === "live") || portalConfig.active !== true ||
      portalConfig.login_page?.enabled !== false || !portalConfig.features) {
    throw portalUnavailable();
  }
  return portalConfig.features;
}

/** Create a session using our dedicated configuration, never the Stripe account's default. */
export async function createBillingPortalSession(
  config: BillingConfig,
  customer: string,
  subscriptionId: string,
  returnUrl: string,
): Promise<string> {
  if (!billingPortalEnabled(config) || !/^cus_[A-Za-z0-9]+$/.test(customer)) throw portalUnavailable();
  const subscription = await fetchSubscription(config, subscriptionId);
  if (subscription.customer !== customer || TERMINAL_STATUSES.has(subscription.status)) {
    throw new HttpError(409, "subscription_unavailable", "This subscription can no longer be managed here. Contact us for help.");
  }

  const configuration = config.portalConfiguration as string;
  const features = await portalFeatures(config, configuration);
  if (features.customer_update?.enabled !== false || features.payment_method_update?.enabled !== true ||
      features.subscription_cancel?.enabled !== true || features.subscription_cancel.mode !== "at_period_end" ||
      features.subscription_cancel.proration_behavior !== "none" || features.subscription_update?.enabled !== false ||
      features.subscription_pause?.enabled === true) {
    throw portalUnavailable();
  }
  return openPortal(config, { customer, configuration, return_url: returnUrl });
}

export function billingUpgradeEnabled(config: BillingConfig): boolean {
  return checkoutEnabled(config) && /^bpc_[A-Za-z0-9]+$/.test(config.upgradeConfiguration ?? "") &&
    /^price_[A-Za-z0-9]+$/.test(config.prices.starter ?? "") && /^price_[A-Za-z0-9]+$/.test(config.prices.pro ?? "");
}

export async function createBillingUpgradeSession(
  config: BillingConfig, customer: string, subscriptionId: string, returnUrl: string,
): Promise<string> {
  if (!billingUpgradeEnabled(config) || !/^cus_[A-Za-z0-9]+$/.test(customer)) throw portalUnavailable();
  const subscription = await fetchSubscription(config, subscriptionId);
  if (subscription.customer !== customer || subscription.status !== "active" ||
      subscription.priceId !== config.prices.starter || !subscription.itemId) {
    throw new HttpError(409, "subscription_unavailable", "This subscription cannot upgrade online. Contact us for help.");
  }
  const configuration = config.upgradeConfiguration as string;
  const price = config.prices.pro as string;
  const features = await portalFeatures(config, configuration, true);
  const update = features.subscription_update;
  if (features.customer_update?.enabled !== false || features.payment_method_update?.enabled !== true ||
      features.subscription_cancel?.enabled !== false ||
      features.subscription_pause?.enabled === true || update?.enabled !== true ||
      update.proration_behavior !== "always_invoice" || update.default_allowed_updates?.join(",") !== "price" ||
      update.products?.length !== 1 || update.products[0].prices?.join(",") !== price) {
    throw portalUnavailable();
  }
  return openPortal(config, {
    customer, configuration, return_url: returnUrl,
    "flow_data[type]": "subscription_update_confirm",
    "flow_data[subscription_update_confirm][subscription]": subscriptionId,
    "flow_data[subscription_update_confirm][items][0][id]": subscription.itemId,
    "flow_data[subscription_update_confirm][items][0][price]": price,
  });
}

async function openPortal(config: BillingConfig, form: Record<string, string>): Promise<string> {
  const { customer, configuration } = form;
  const session = await stripeRequest(config, "billing_portal/sessions", form, crypto.randomUUID(), stripeHttp.fetch);
  const invalidSession = () => new HttpError(502, "billing_upstream_error", "Unexpected billing session from the payment provider");
  if (session.customer !== customer || session.configuration !== configuration || typeof session.url !== "string") throw invalidSession();
  const url = URL.parse(session.url);
  if (url?.origin !== "https://billing.stripe.com" || url.username || url.password) throw invalidSession();
  return url.href;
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
  const mode = requireMode(config);
  const secretKey = config.secretKey as string;
  let body: Record<string, unknown> | null;
  try {
    const response = await fetcher(`https://api.stripe.com/v1/${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": idempotencyKey,
      },
      body: new URLSearchParams(form),
      signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
    });
    body = response.ok ? (await response.json()) as Record<string, unknown> : null;
  } catch {
    throw new HttpError(502, "billing_upstream_error", "The payment provider could not be reached");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(502, "billing_upstream_error", "The payment provider rejected the request");
  }
  if (body.livemode !== (mode === "live")) {
    // Defence in depth: a key never yields objects of the other mode.
    throw new HttpError(503, "billing_unavailable", "Billing mode mismatch");
  }
  return body;
}

export function httpsUrl(value: unknown, field: string): string {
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

/**
 * What Checkout tells the buyer about the plan. The line item carries only the Stripe
 * product name, so the plan and its quota go in the text above the pay button. Adaptive
 * pricing stays off so Checkout bills in the Price's own currency, the one /pricing shows.
 * scripts/ci-stripe-proof.sh sends the same fields for the Starter proof session.
 */
export function checkoutPresentation(plan: PlanId): Record<string, string> {
  const { name, monthlyQuota } = PLANS[plan];
  return {
    "adaptive_pricing[enabled]": "false",
    "custom_text[submit][message]": `Game Data API ${name} plan: ${monthlyQuota.toLocaleString("en-US")} requests a month, billed monthly in the price shown. Cancel any time from your account.`,
  };
}

export interface CheckoutInput {
  accountId: string;
  stripeCustomerId: string | null;
  email: string | null;
  plan: unknown;
  successUrl: unknown;
  cancelUrl: unknown;
  /** Unix seconds when Stripe expires the session (at least 30 minutes ahead). */
  expiresAt?: number;
  attemptId?: string;
}

export async function createCheckoutSession(
  config: BillingConfig,
  input: CheckoutInput,
  fetcher: typeof fetch = stripeHttp.fetch,
): Promise<{ url: string; sessionId: string; customerId: string; plan: PlanId; priceId: string; expiresAt: number | null }> {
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
      ...checkoutPresentation(input.plan),
      success_url: successUrl,
      ...(input.expiresAt ? { expires_at: String(input.expiresAt) } : {}),
      cancel_url: cancelUrl,
      "metadata[account_id]": input.accountId,
      "metadata[plan]": input.plan,
      "subscription_data[metadata][account_id]": input.accountId,
      "subscription_data[metadata][plan]": input.plan,
    },
    input.attemptId ?? crypto.randomUUID(),
    fetcher,
  );
  const expiresAt = Number.isSafeInteger(session.expires_at) ? (session.expires_at as number) : input.expiresAt ?? null;
  return { url: String(session.url), sessionId: String(session.id), customerId, plan: input.plan, priceId: price, expiresAt };
}

export interface CheckoutState {
  status: "open" | "complete" | "expired";
  url: string | null;
  subscriptionId: string | null;
  customerId: string | null;
  invoiceId: string | null;
  metadata: Record<string, unknown>;
}

/** A Checkout session's current state in Stripe. Fails closed (502) when it can't be read. */
export async function fetchCheckoutSession(config: BillingConfig, sessionId: string, fetcher: typeof fetch = stripeHttp.fetch): Promise<CheckoutState> {
  const mode = requireMode(config);
  const upstream = () => new HttpError(502, "billing_upstream_error", "The payment provider could not be reached");
  let body: Record<string, unknown> | null;
  try {
    const response = await fetcher(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
      headers: { Authorization: `Bearer ${config.secretKey}` },
      signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
    });
    if (!response.ok) throw upstream();
    body = (await response.json()) as Record<string, unknown> | null;
  } catch {
    throw upstream();
  }
  if (typeof body !== "object" || body === null) throw upstream();
  const status = body.status;
  if (body.livemode !== (mode === "live") || (status !== "open" && status !== "complete" && status !== "expired")) {
    throw new HttpError(502, "billing_upstream_error", "Unexpected checkout session from the payment provider");
  }
  const subscription = typeof body.subscription === "string" ? body.subscription : (body.subscription as { id?: unknown } | null)?.id;
  const customer = typeof body.customer === "string" ? body.customer : (body.customer as { id?: unknown } | null)?.id;
  const invoice = typeof body.invoice === "string" ? body.invoice : (body.invoice as { id?: unknown } | null)?.id;
  const metadata = typeof body.metadata === "object" && body.metadata !== null ? (body.metadata as Record<string, unknown>) : {};
  return {
    status,
    url: typeof body.url === "string" ? body.url : null,
    subscriptionId: typeof subscription === "string" ? subscription : null,
    customerId: typeof customer === "string" ? customer : null,
    invoiceId: typeof invoice === "string" ? invoice : null,
    metadata,
  };
}

/**
 * Whether this is the proof session CI opened for this deploy attempt, expired, under this
 * key: Stripe's own copy must carry the proof purpose and this `deployId`, so a probe from
 * an earlier deploy (Stripe re-signs retries) never counts. False when this key's account
 * has no such session (Stripe 404), it is another deploy's, or it was paid; still open or
 * unreadable is a 503, so Stripe redelivers and the proof isn't lost to a transient failure.
 */
export async function proofSessionExpired(config: BillingConfig, sessionId: string, deployId: string, fetcher: typeof fetch = stripeHttp.fetch): Promise<boolean> {
  requireMode(config);
  const retry = () => new HttpError(503, "billing_upstream_error", "Could not confirm the proof session yet; retry");
  let missing = false;
  const probe: typeof fetch = async (input, init) => {
    const response = await fetcher(input, init);
    missing = response.status === 404;
    return response;
  };
  try {
    const state = await fetchCheckoutSession(config, sessionId, probe);
    if (state.metadata.purpose !== PROOF_SESSION_PURPOSE || state.metadata.deploy !== deployId) return false;
    if (state.status === "open") throw retry();
    return state.status === "expired";
  } catch (error) {
    if (missing) return false;
    throw error instanceof HttpError && error.status === 503 ? error : retry();
  }
}

/** Stripe arbitrates expiration against payment. Read back the state if the POST loses or times out. */
export async function expireCheckoutSession(config: BillingConfig, sessionId: string, fetcher: typeof fetch = stripeHttp.fetch): Promise<"expired" | "complete"> {
  const unexpected = () => new HttpError(502, "billing_upstream_error", "The payment provider could not confirm the checkout closed");
  try {
    const result = await stripeRequest(config, `checkout/sessions/${encodeURIComponent(sessionId)}/expire`, {}, `expire-${sessionId}`, fetcher);
    if (result.id === sessionId && result.status === "expired") return "expired";
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 502) throw error;
  }
  const state = await fetchCheckoutSession(config, sessionId, fetcher);
  if (state.status === "open") throw unexpected();
  return state.status;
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
  /**
   * A Checkout session that will never be paid (expired, or its delayed payment failed): it
   * stops blocking a new Checkout, and a subscription it made without payment is canceled.
   */
  | { kind: "unpaid"; sessionId: string; subscriptionId: string | null }
  /** Some change to a subscription: re-read it and apply its current state to the account whose current subscription it is. */
  | { kind: "plan"; subscriptionId: string }
  | { kind: "ignore" };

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
  if (event.type === "checkout.session.async_payment_failed" || event.type === "checkout.session.expired") {
    if (typeof object.id !== "string") return { kind: "ignore" };
    const subscription = event.type === "checkout.session.async_payment_failed" && typeof object.subscription === "string" ? object.subscription : null;
    return { kind: "unpaid", sessionId: object.id, subscriptionId: subscription };
  }
  if (event.type.startsWith("customer.subscription.")) {
    if (typeof object.id !== "string") return { kind: "ignore" };
    return { kind: "plan", subscriptionId: object.id };
  }
  if (event.type === "invoice.paid") {
    // A paid invoice can settle a plan change without changing the subscription itself (a
    // renewal that bills a deferred upgrade), so it re-reads its subscription too. Older API
    // versions name the subscription on the invoice, newer ones under parent.
    const parent = object.parent as { subscription_details?: { subscription?: unknown } } | null | undefined;
    const subscription = typeof object.subscription === "string" ? object.subscription : parent?.subscription_details?.subscription;
    return typeof subscription === "string" ? { kind: "plan", subscriptionId: subscription } : { kind: "ignore" };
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
  itemId: string | null;
  /** The subscription's most recent invoice, when Stripe reports one. */
  latestInvoice?: string | null;
}

/** Reads the state of the exact invoice issued for a Checkout. */
export async function checkoutInvoiceStatus(config: BillingConfig, invoice: string, fetcher: typeof fetch = stripeHttp.fetch): Promise<string> {
  const mode = requireMode(config);
  const upstream = () => new HttpError(502, "billing_upstream_error", "The payment provider did not settle the subscription");
  if (!/^in_[A-Za-z0-9]+$/.test(invoice)) throw upstream();
  try {
    const response = await fetcher(`https://api.stripe.com/v1/invoices/${invoice}`, {
      headers: { Authorization: `Bearer ${config.secretKey}` },
      signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
    });
    const body = await response.json() as { id?: unknown; livemode?: unknown; status?: unknown } | null;
    if (!response.ok || body?.id !== invoice || body.livemode !== (mode === "live") || typeof body.status !== "string") throw upstream();
    return body.status;
  } catch {
    throw upstream();
  }
}

/** Reads a subscription's current state from Stripe, in the key's mode. */
export async function fetchSubscription(
  config: BillingConfig,
  subscriptionId: string,
  fetcher: typeof fetch = stripeHttp.fetch,
): Promise<SubscriptionState> {
  if (!/^sub_[A-Za-z0-9]+$/.test(subscriptionId)) {
    throw new HttpError(503, "billing_unavailable", "Billing is not available in this environment");
  }
  const mode = requireMode(config);
  const secretKey = config.secretKey as string;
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
  if (typeof body !== "object" || body === null || body.livemode !== (mode === "live") || typeof body.customer !== "string" || typeof body.status !== "string") {
    throw new HttpError(502, "billing_upstream_error", "Unexpected subscription from the payment provider");
  }
  const items = (body.items as { data?: { id?: unknown; price?: { id?: string } }[] } | undefined)?.data ?? [];
  const latest = typeof body.latest_invoice === "string" ? body.latest_invoice : (body.latest_invoice as { id?: unknown } | null | undefined)?.id;
  return {
    id: subscriptionId,
    customer: body.customer,
    status: body.status,
    priceId: items[0]?.price?.id ?? null,
    itemId: typeof items[0]?.id === "string" ? items[0].id : null,
    latestInvoice: typeof latest === "string" ? latest : null,
  };
}

/**
 * The latest invoice must show a positive collection attributable to the current item
 * and price. An unreadable invoice is a 502 so Stripe retries the event.
 */
export async function priceSettled(config: BillingConfig, subscription: SubscriptionState, fetcher: typeof fetch = stripeHttp.fetch): Promise<boolean> {
  const mode = requireMode(config);
  const invoice = subscription.latestInvoice;
  if (!invoice || !subscription.priceId || !subscription.itemId || !/^in_[A-Za-z0-9]+$/.test(invoice)) return false;
  const upstream = () => new HttpError(502, "billing_upstream_error", "The payment provider could not be reached");
  const get = async (path: string): Promise<Record<string, unknown>> => {
    let body: Record<string, unknown> | null;
    try {
      const response = await fetcher(`https://api.stripe.com/v1/${path}`, {
        headers: { Authorization: `Bearer ${config.secretKey}` },
        signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
      });
      if (!response.ok) throw upstream();
      body = (await response.json()) as Record<string, unknown> | null;
    } catch {
      throw upstream();
    }
    if (typeof body !== "object" || body === null) throw upstream();
    return body;
  };
  type Amount = { amount?: unknown };
  type Line = {
    id?: unknown;
    amount?: unknown;
    livemode?: boolean;
    price?: { id?: unknown } | string | null;
    pricing?: { price_details?: { price?: unknown } } | null;
    subscription_item?: unknown;
    parent?: { type?: string; subscription_item_details?: { subscription_item?: unknown; subscription?: unknown } } | null;
    discount_amounts?: Amount[] | null;
    pretax_credit_amounts?: Amount[] | null;
  };
  type Lines = { data?: Line[]; has_more?: boolean };
  const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
  const sumPositive = (amounts: Amount[]) => {
    if (!Array.isArray(amounts)) throw upstream();
    return amounts.reduce((sum, entry) => {
      if (!integer(entry?.amount)) throw upstream();
      return sum + Math.max(0, entry.amount);
    }, 0);
  };
  const body = await get(`invoices/${invoice}`);
  if (body.id !== invoice || body.livemode !== (mode === "live") || body.customer !== subscription.customer) throw upstream();
  const paid = body.amount_paid;
  const due = body.amount_due;
  if (body.status !== "paid" || !integer(paid) || !integer(due) || due <= 0 || paid < due || body.amount_remaining !== 0) return false;

  // Count discounts and credits once. Same-item, same-price credits offset its charge
  // across all pages. The collected amount, capped at what was due, must exceed the
  // other charges, taxes, shipping and prior debt to prove some of it covered the upgrade.
  let net = 0;
  const balance = body.starting_balance;
  const shipping = body.amount_shipping;
  let other = (integer(balance) ? Math.max(0, balance) : 0) + (integer(shipping) ? Math.max(0, shipping) : 0);
  const taxes = (body.total_taxes ?? body.total_tax_amounts ?? []) as Amount[];
  other += sumPositive(taxes);
  let lines = body.lines as Lines | undefined;
  for (let page = 0; page < 10; page++) {
    if (!Array.isArray(lines?.data) || typeof lines.has_more !== "boolean") throw upstream();
    for (const line of lines.data) {
      if (!integer(line.amount) || (line.livemode !== undefined && line.livemode !== (mode === "live"))) throw upstream();
      const price = typeof line.price === "string" ? line.price : (line.price?.id ?? line.pricing?.price_details?.price);
      const details = line.parent?.subscription_item_details;
      const item = line.parent ? (line.parent.type === "subscription_item_details" ? details?.subscription_item : null) : line.subscription_item;
      const credits = sumPositive(line.pretax_credit_amounts ?? line.discount_amounts ?? []);
      const amount = line.amount > 0 ? Math.max(0, line.amount - credits) : line.amount;
      if (item === subscription.itemId && price === subscription.priceId && (!details?.subscription || details.subscription === subscription.id)) net += amount;
      else other += Math.max(0, amount);
    }
    if (!lines.has_more) return net > 0 && due > other;
    const last = lines.data.at(-1)?.id;
    if (typeof last !== "string") throw upstream();
    lines = (await get(`invoices/${invoice}/lines?limit=100&starting_after=${encodeURIComponent(last)}`)) as Lines;
  }
  return false;
}

/** Subscription states Stripe never leaves: `unpaid` and `past_due` can still be paid. */
export const TERMINAL_STATUSES = new Set(["canceled", "incomplete_expired"]);

/**
 * Ends a subscription whose first payment failed, so it can never charge for access we
 * never granted, unless it has been paid meanwhile: returns "paid" (fulfil it), "ended",
 * or "reconcile" when newer billing activity makes canceling unsafe (logged; left open).
 * The open invoice is voided before the cancel, and a voided invoice can't be paid, so a
 * payment can't slip in between; a void refused because the invoice was paid means "paid".
 * Anything unsettled is a 502, so Stripe retries the event.
 */
export async function endUnpaidSubscription(
  config: BillingConfig,
  subscriptionId: string,
  checkoutInvoice: string | null,
  fetcher: typeof fetch = stripeHttp.fetch,
  /** Reserves the Checkout for cleanup before the first destructive Stripe call. */
  reserveCleanup: () => Promise<boolean> = async () => true,
): Promise<"paid" | "ended" | "reconcile"> {
  const mode = requireMode(config);
  const upstream = () => new HttpError(502, "billing_upstream_error", "The payment provider did not settle the subscription");
  const call = async (path: string, method: "POST" | "DELETE") => {
    try {
      const response = await fetcher(`https://api.stripe.com/v1/${path}`, {
        method,
        // No idempotency key: void and cancel are idempotent in Stripe, and a key would
        // replay a cached error on every retry.
        headers: { Authorization: `Bearer ${config.secretKey}` },
        signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
      });
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      return { ok: response.ok && body?.livemode === (mode === "live"), body };
    } catch {
      return { ok: false, body: null };
    }
  };
  // Every decision is about the Checkout's own invoice (from Stripe's copy of the
  // session), never whatever invoice the subscription made last.
  const invoice = checkoutInvoice;
  if (!invoice || !/^in_[A-Za-z0-9]+$/.test(invoice)) throw upstream();
  const before = await fetchSubscription(config, subscriptionId, fetcher);
  const status = () => checkoutInvoiceStatus(config, invoice, fetcher);
  if ((await status()) === "paid") return "paid";
  // Already ended (say by an earlier delivery whose final read failed): safe to release only
  // if nothing newer was billed before it ended.
  if (TERMINAL_STATUSES.has(before.status)) return before.latestInvoice === invoice ? "ended" : "reconcile";
  // Newer billing activity on a subscription no account holds (say a price change made a
  // proration invoice): canceling could undo something else, so leave it for a person.
  if (before.latestInvoice !== invoice || !(await reserveCleanup())) return "reconcile";
  const preVoid = await fetchSubscription(config, subscriptionId, fetcher);
  if (preVoid.latestInvoice !== invoice || preVoid.status !== before.status || preVoid.priceId !== before.priceId ||
      preVoid.itemId !== before.itemId || preVoid.customer !== before.customer) return "reconcile";
  if (!(await call(`invoices/${invoice}/void`, "POST")).ok) {
    const now = await status();
    if (now === "paid") return "paid";
    if (now !== "void") throw upstream();
  }
  // Billing can move while the void runs (say a proration invoice paid meanwhile): cancel
  // only a subscription that still shows exactly what was checked above.
  const after = await fetchSubscription(config, subscriptionId, fetcher);
  if (after.latestInvoice !== invoice || after.priceId !== before.priceId || after.itemId !== before.itemId ||
      after.customer !== before.customer) return "reconcile";
  if (TERMINAL_STATUSES.has(after.status)) return "ended";
  // Voiding a subscription's first invoice can make Stripe mark it active; with the same
  // (now void) invoice still the latest and the same price, nothing else happened.
  const sameStatus = after.status === before.status || after.status === "active";
  if (!sameStatus) return "reconcile";
  await call(`subscriptions/${subscriptionId}`, "DELETE");
  const ended = await fetchSubscription(config, subscriptionId, fetcher);
  if (!TERMINAL_STATUSES.has(ended.status)) throw upstream();
  // Stripe has no conditional cancel: a newer invoice made between the read above and the
  // cancel (say a paid proration) can only be caught here, and is left for a person.
  if (ended.latestInvoice !== invoice || ended.priceId !== before.priceId || ended.itemId !== before.itemId) return "reconcile";
  return "ended";
}

/**
 * The `billing_events` row recording that a Stripe event verified under this webhook secret
 * (and this environment's mode). Checkout opens only once it exists: a webhook secret that
 * is not the endpoint's signing secret would take payments it can never fulfil. The proof
 * is scoped to the deploy attempt (DEPLOY_ID), Stripe key and webhook secret, and only CI's
 * own probe counts: the expiry of the Checkout session it opened for this deploy attempt
 * (scripts/ci-stripe-proof.sh), which the Worker reads back under its own key.
 */
export async function webhookProofId(config: Pick<BillingConfig, "secretKey" | "webhookSecret">, deployId = "local"): Promise<string> {
  const scope = `game-data-api webhook proof ${deployId} ${config.secretKey ?? ""} ${config.webhookSecret ?? ""}`;
  return `webhook-proof:${(await sha256Hex(scope)).slice(0, 32)}`;
}

/** Metadata CI puts on its proof Checkout session (scripts/ci-stripe-proof.sh). */
export const PROOF_SESSION_PURPOSE = "deploy_webhook_proof";

/**
 * The access a subscription's *current* state grants. Webhooks only say which
 * subscription changed; access always follows this, so delivery order does not matter.
 * Returns null when the state grants nothing new (e.g. incomplete) and changes nothing.
 */
export function accessFor(
  config: BillingConfig,
  subscription: SubscriptionState,
  retiredPlan: PlanId | null = null,
): { plan: PlanId; ended: boolean } | null {
  // Only states Stripe never leaves end the link to the account. `unpaid` grants nothing
  // but stays linked, so paying it later (Stripe reactivates it) finds the account again,
  // and no second Checkout opens while it can still be paid.
  if (TERMINAL_STATUSES.has(subscription.status)) return { plan: "free", ended: true };
  if (subscription.status === "unpaid") return { plan: "free", ended: false };
  if (subscription.status !== "active" && subscription.status !== "trialing" && subscription.status !== "past_due") return null;
  // A price no longer configured still maps to the plan it was sold as (`retiredPlan`,
  // from our own Checkout records), so rotating a price never strands a subscriber.
  const plan = planForPrice(config, subscription.priceId ?? "") ?? retiredPlan;
  return plan ? { plan, ended: false } : null;
}

const PRICE_CACHE_SECONDS = 3_600;

/** "$49 / month" from a Stripe Price, or null if it is not a plain recurring amount. */
export function formatPrice(price: Record<string, unknown>): string | null {
  const amount = price.unit_amount;
  const currency = price.currency;
  const recurring = price.recurring as { interval?: unknown; interval_count?: unknown } | null | undefined;
  const interval = recurring?.interval;
  if (
    !Number.isSafeInteger(amount) || typeof currency !== "string" || !/^[a-z]{3}$/.test(currency) ||
    typeof interval !== "string" || (recurring?.interval_count ?? 1) !== 1
  ) {
    return null;
  }
  const format = new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() });
  const digits = format.resolvedOptions().maximumFractionDigits ?? 2;
  const value = (amount as number) / 10 ** digits;
  const whole = Number.isInteger(value)
    ? new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase(), maximumFractionDigits: 0 }).format(value)
    : format.format(value);
  return `${whole} / ${interval}`;
}

/**
 * Display prices for the purchasable plans, read from Stripe and cached for an hour in the
 * edge cache. Any failure leaves that plan out ("shown at checkout"); pages never fail on it.
 */
export async function planAmounts(
  config: BillingConfig,
  fetcher: typeof fetch = stripeHttp.fetch,
  cache: Cache | undefined = (globalThis as { caches?: CacheStorage & { default?: Cache } }).caches?.default,
): Promise<Partial<Record<PlanId, string>>> {
  const mode = stripeMode(config);
  if (!mode) return {};
  const out: Partial<Record<PlanId, string>> = {};
  await Promise.all(
    Object.entries(config.prices).map(async ([plan, priceId]) => {
      if (!priceId || !isPlanId(plan) || !/^price_[A-Za-z0-9_]+$/.test(priceId)) return;
      const cacheKey = `https://stripe-prices.game-data-api.internal/${mode}/${priceId}`;
      try {
        const cached = await cache?.match(cacheKey);
        if (cached) {
          out[plan] = await cached.text();
          return;
        }
        const response = await fetcher(`https://api.stripe.com/v1/prices/${priceId}`, {
          headers: { Authorization: `Bearer ${config.secretKey}` },
          signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
        });
        if (!response.ok) return;
        const body = (await response.json()) as Record<string, unknown>;
        if (body.livemode !== (mode === "live")) return;
        const text = formatPrice(body);
        if (!text) return;
        out[plan] = text;
        await cache?.put(cacheKey, new Response(text, { headers: { "Cache-Control": `max-age=${PRICE_CACHE_SECONDS}` } }));
      } catch {
        console.error({ code: "stripe_price_lookup_failed" });
      }
    }),
  );
  return out;
}
