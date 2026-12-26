import type { AccountLimiter } from "./limiter";
import type { IgdbImageMirror } from "./images/mirror";

export type D1Reader = Pick<D1Database, "prepare" | "batch">;

export interface StagingPriceSample {
  everyHours: number;
  regions: readonly string[];
  products: Readonly<Partial<Record<string, readonly string[]>>>;
}

export interface WorkerEnv {
  IGDB_CLIENT_ID?: string;
  IGDB_CLIENT_SECRET?: string;
  IGDB_IMAGE_SIGNING_KEY?: string;
  STEAM_WEB_API_KEY?: string;
  DB: D1Database;
  AI?: Ai;
  MAP_DECISION_MODEL?: string;
  DATA: R2Bucket;
  REFRESH_QUEUE: Queue;
  PRICE_ALERT_QUEUE?: Queue;
  STEAM_NEWS_QUEUE?: Queue;
  STEAM_NEWS?: string;
  NEWS_PAID_READ?: "on" | "off";
  STEAM_NEWS_AI?: string;
  PUBLISHER_NEWS?: string;
  NEWS_WEBHOOKS?: "on" | "off";
  METERING: AnalyticsEngineDataset;
  LIMITER: DurableObjectNamespace<AccountLimiter>;
  AUTH_LIMITER?: RateLimit;
  IMAGE_LIMITER: RateLimit;
  IMAGE_MIRROR: DurableObjectNamespace<IgdbImageMirror>;
  BUILD_COMMIT: string;
  SDK_RELEASE?: string;
  CF_WEB_ANALYTICS_TOKEN?: string;
  DEPLOY_ID?: string;
  BILLING?: string;
  SALE_CALENDAR?: "on" | "off";
  KEY_ENV: "test" | "live";
  STAGING_PRICE_SAMPLE?: StagingPriceSample;
  METERING_DATASET: string;
  CF_ACCOUNT_ID?: string;
  CF_ANALYTICS_TOKEN?: string;
  CF_STATUS_LOGS_TOKEN?: string;
  PUBLIC_STATUS?: "on" | "off";
  ADMIN_TOKEN_SHA256?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PORTAL_CONFIGURATION?: string;
  STRIPE_UPGRADE_CONFIGURATION?: string;
  STRIPE_PRICE_STARTER?: string;
  STRIPE_PRICE_PRO?: string;
  STRIPE_PRICE_BUSINESS?: string;
  SIGNUP_LIMITER?: RateLimit;
  SIGNUP_EMAIL?: SendEmail;
  EMAIL_FROM?: string;
  SIGNUP_DELIVERY?: "email" | "response";
  INGEST_TICKET_SECRET?: string;
  INGEST_TICKET_SECRET_BATTLENET?: string;
  INGEST_TICKET_SECRET_ESHOP?: string;
  BATTLENET_INGEST?: "on" | "off";
  INGEST_STORES?: string;
  ESHOP_PRICE_INGEST?: "on" | "off";
  GOG_US_HOT_PILOT_DAY?: string;
  PSN_DETAIL_DAILY_CAP?: string;
  EA_SUBSCRIPTION_WRITE_PILOT?: "on" | "off";
  [collectorKey: `INGEST_KEY_${string}`]: string | undefined;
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

export function ingestStoreListed(env: WorkerEnv, store: string): boolean {
  if (store === "battlenet") return env.BATTLENET_INGEST === "on";
  return (env.INGEST_STORES ?? "").split(",").some((entry) => entry.trim() === store);
}

export function storeIngestEnabled(env: WorkerEnv, store: string): boolean {
  if (!ingestGateOpen(env, store)) return false;
  if (store === "eshop") return eshopPriceIngestEnabled(env);
  return Boolean(env[`INGEST_KEY_${envSuffix(store)}`] && ingestTicketSecret(env, store));
}

export function ingestGateOpen(env: WorkerEnv, store: string): boolean {
  if (store === "eshop") return env.ESHOP_PRICE_INGEST === "on";
  const gated = store === "battlenet" || env.KEY_ENV !== "test";
  return !gated || ingestStoreListed(env, store);
}

export function eshopPriceIngestEnabled(env: WorkerEnv): boolean {
  return (
    env.ESHOP_PRICE_INGEST === "on" &&
    Boolean(env.INGEST_KEY_ESHOP && env.INGEST_TICKET_SECRET_ESHOP)
  );
}

export function ingestTicketSecret(env: WorkerEnv, store: string): string | undefined {
  const dedicated = env[`INGEST_TICKET_SECRET_${envSuffix(store)}`];
  const secret =
    store === "eshop"
      ? dedicated
      : dedicated || (env.KEY_ENV === "test" ? env.INGEST_TICKET_SECRET : undefined);
  return secret ? `gda-ticket:${env.KEY_ENV}:${secret}` : undefined;
}
