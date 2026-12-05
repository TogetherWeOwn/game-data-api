import type { AccountLimiter } from "./limiter";
import type { IgdbImageMirror } from "./images/mirror";

/** Query surface shared by the primary binding and a request's read session. */
export type D1Reader = Pick<D1Database, "prepare" | "batch">;

export interface StagingPriceSample {
  everyHours: number;
  regions: readonly string[];
  products: Readonly<Partial<Record<string, readonly string[]>>>;
}

export interface WorkerEnv {
  IGDB_CLIENT_ID?: string;
  IGDB_CLIENT_SECRET?: string;
  /** 32 random bytes, hex-encoded. Signs images and derives the distinct bulk export signing key. */
  IGDB_IMAGE_SIGNING_KEY?: string;
  /** Secret, optional: Steam Web API key, sent with Global popularity reads when set. */
  STEAM_WEB_API_KEY?: string;
  DB: D1Database;
  /** Workers AI, for the catalog mapping decision model (src/catalog/mapdecide.ts). Unset: no decisions. */
  AI?: Ai;
  /** Optional: the decision model; defaults to @cf/cloudflare/clef. */
  MAP_DECISION_MODEL?: string;
  DATA: R2Bucket;
  REFRESH_QUEUE: Queue;
  PRICE_ALERT_QUEUE?: Queue;
  STEAM_NEWS_QUEUE?: Queue;
  /** "canary" admits at most 25 mapped Steam apps. Anything else disables collection. */
  STEAM_NEWS?: string;
  /** Paid official news history is exposed only when this switch is on. */
  NEWS_PAID_READ?: "on" | "off";
  /** Optional classification of eligible official posts only. */
  STEAM_NEWS_AI?: string;
  PUBLISHER_NEWS?: string;
  /** Enables management and dispatch after the paid-news release gate. */
  NEWS_WEBHOOKS?: "on" | "off";
  METERING: AnalyticsEngineDataset;
  LIMITER: DurableObjectNamespace<AccountLimiter>;
  /** Workers rate limit on D1 lookups of uncached key ids, per client IP. */
  AUTH_LIMITER?: RateLimit;
  IMAGE_LIMITER: RateLimit;
  IMAGE_MIRROR: DurableObjectNamespace<IgdbImageMirror>;
  BUILD_COMMIT: string;
  /** SHA-256 of the public SDK release's checksum file, set by the deploy. */
  SDK_RELEASE?: string;
  /** Public Cloudflare Web Analytics site token for this environment's hostname. */
  CF_WEB_ANALYTICS_TOKEN?: string;
  /** The deploy attempt (CI run id and attempt); scopes the Stripe webhook proof. */
  DEPLOY_ID?: string;
  /** "on" only when the deploy carries Stripe secrets; anything else closes new Checkout. */
  BILLING?: string;
  /** Enables Starter+ sale calendar responses. */
  SALE_CALENDAR?: "on" | "off";
  /** `test` on local and staging, `live` on production. Keys carry it and must match. */
  KEY_ENV: "test" | "live";
  /** Replaces scheduled collection with a small price sample on shared staging. */
  STAGING_PRICE_SAMPLE?: StagingPriceSample;
  /** Analytics Engine dataset bound to METERING, for SQL readback. */
  METERING_DATASET: string;
  /** Cloudflare account that owns the dataset, for SQL readback. */
  CF_ACCOUNT_ID?: string;
  /** Secret: Cloudflare API token with Account Analytics Read only. */
  CF_ANALYTICS_TOKEN?: string;
  /** Secret: Workers Observability Read, for aggregate status queries of this Worker. */
  CF_STATUS_LOGS_TOKEN?: string;
  PUBLIC_STATUS?: "on" | "off";
  /** Secret: SHA-256 hex of the operator token for /v1/admin. Unset disables admin routes. */
  ADMIN_TOKEN_SHA256?: string;
  /**
   * Secret: Stripe secret key. `sk_test_`/`rk_test_` everywhere; `sk_live_`/`rk_live_` is
   * accepted only on production (KEY_ENV=live), which turns on live billing.
   */
  STRIPE_SECRET_KEY?: string;
  /** Secret: Stripe webhook signing secret (whsec_) of the endpoint in the key's mode. */
  STRIPE_WEBHOOK_SECRET?: string;
  /** Dedicated Stripe customer portal configuration in this deployment's mode. */
  STRIPE_PORTAL_CONFIGURATION?: string;
  /** Separate Stripe portal configuration that offers only Starter to Pro. */
  STRIPE_UPGRADE_CONFIGURATION?: string;
  /** Secrets: Stripe price ids per plan, in the key's mode. */
  STRIPE_PRICE_STARTER?: string;
  STRIPE_PRICE_PRO?: string;
  STRIPE_PRICE_BUSINESS?: string;
  /** Workers rate limit on signup and sign-in link requests, per client IP. */
  SIGNUP_LIMITER?: RateLimit;
  /** Cloudflare Email Service binding for signup links (production). */
  SIGNUP_EMAIL?: SendEmail;
  /** Sender address for signup links, on a domain onboarded to Email Service. */
  EMAIL_FROM?: string;
  /**
   * How signup links reach the visitor: `email`, or `response` (shown on the page, for
   * test-key environments only; refused in code when KEY_ENV=live). Unset closes signup.
   */
  SIGNUP_DELIVERY?: "email" | "response";
  /** Secret: signs ingest work tickets. Worker only; collectors never hold it. */
  INGEST_TICKET_SECRET?: string;
  /** Secret: signs Battle.net work tickets independently of the other stores. */
  INGEST_TICKET_SECRET_BATTLENET?: string;
  /** Secret: signs Nintendo regional price tickets independently of the other stores. */
  INGEST_TICKET_SECRET_ESHOP?: string;
  /** Battle.net collector runs only with the explicit opt-in and both ingest credentials. */
  BATTLENET_INGEST?: "on" | "off";
  /**
   * Comma-separated home-line stores whose signed ingest is open on a live deployment
   * (`gmg,humble`). Each listed store also needs its key and `INGEST_TICKET_SECRET_<STORE>`.
   */
  INGEST_STORES?: string;
  /** Opt-in for the signed Nintendo regional price collector. */
  ESHOP_PRICE_INGEST?: "on" | "off";
  /** One explicitly selected non-sale UTC day (YYYY-MM-DD) for the GOG US pricing pilot. */
  GOG_US_HOT_PILOT_DAY?: string;
  /** Opt-in to writing only membership changes on complete US EA Play refreshes. */
  EA_SUBSCRIPTION_WRITE_PILOT?: "on" | "off";
  /** Secrets: one collector key per home-line store (`INGEST_KEY_EPIC`). Unset disables that ingest. */
  [collectorKey: `INGEST_KEY_${string}`]: string | undefined;
  /** Secrets: dedicated per-store ticket secrets (`INGEST_TICKET_SECRET_GMG`). Worker only. */
  [ticketSecret: `INGEST_TICKET_SECRET_${string}`]: string | undefined;
}

export function stagingPriceSample(env: WorkerEnv): StagingPriceSample | undefined {
  return env.KEY_ENV === "test" ? env.STAGING_PRICE_SAMPLE : undefined;
}

export function statusEnabled(env: WorkerEnv): boolean {
  return env.KEY_ENV !== "live" || env.PUBLIC_STATUS === "on";
}

export function newsPaidReadEnabled(env: WorkerEnv): boolean {
  return env.NEWS_PAID_READ === "on";
}

export function newsWebhooksEnabled(env: WorkerEnv): boolean {
  return newsPaidReadEnabled(env) && env.NEWS_WEBHOOKS === "on";
}

export function battleNetIngestEnabled(env: WorkerEnv): boolean {
  return storeIngestEnabled(env, "battlenet");
}

function envSuffix(store: string): string {
  return store.toUpperCase().replaceAll("-", "_");
}

/**
 * Stores explicitly opened by `INGEST_STORES`. Battle.net answers only to its own `BATTLENET_INGEST`
 * switch, so turning that switch off always closes it.
 */
export function ingestStoreListed(env: WorkerEnv, store: string): boolean {
  if (store === "battlenet") return env.BATTLENET_INGEST === "on";
  return (env.INGEST_STORES ?? "").split(",").some((entry) => entry.trim() === store);
}

/**
 * Whether a home-line store may submit signed ingest. Live deployments accept only listed stores
 * with their own key and dedicated ticket secret, so a staging or shared ticket can never sign
 * production work. Test deployments keep the shared ticket secret; Battle.net always needs its switch.
 */
export function storeIngestEnabled(env: WorkerEnv, store: string): boolean {
  if (!ingestGateOpen(env, store)) return false;
  if (store === "eshop") return eshopPriceIngestEnabled(env);
  return Boolean(env[`INGEST_KEY_${envSuffix(store)}`] && ingestTicketSecret(env, store));
}

/**
 * Whether the deployment's switches open a store's ingest, ignoring credentials. A closed gate is a
 * deliberate refusal; an open gate without its credentials is a broken deployment.
 */
export function ingestGateOpen(env: WorkerEnv, store: string): boolean {
  if (store === "eshop") return env.ESHOP_PRICE_INGEST === "on";
  const gated = store === "battlenet" || env.KEY_ENV !== "test";
  return !gated || ingestStoreListed(env, store);
}

export function eshopPriceIngestEnabled(env: WorkerEnv): boolean {
  return env.ESHOP_PRICE_INGEST === "on" && Boolean(env.INGEST_KEY_ESHOP && env.INGEST_TICKET_SECRET_ESHOP);
}

/**
 * The key that signs a store's work tickets: its dedicated secret when set, else the shared secret
 * on test deployments only (eShop always uses its dedicated secret). The key is bound to the
 * deployment's key environment, so a ticket issued by staging never verifies on live even if the
 * two environments were given the same secret.
 */
export function ingestTicketSecret(env: WorkerEnv, store: string): string | undefined {
  const dedicated = env[`INGEST_TICKET_SECRET_${envSuffix(store)}`];
  const secret = store === "eshop" ? dedicated : dedicated || (env.KEY_ENV === "test" ? env.INGEST_TICKET_SECRET : undefined);
  return secret ? `gda-ticket:${env.KEY_ENV}:${secret}` : undefined;
}
