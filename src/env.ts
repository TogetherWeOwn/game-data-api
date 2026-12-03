import type { AccountLimiter } from "./limiter";
import type { IgdbImageMirror } from "./images/mirror";

export interface WorkerEnv {
  IGDB_CLIENT_ID?: string;
  IGDB_CLIENT_SECRET?: string;
  /** 32 random bytes, hex-encoded. Unset disables signed image delivery. */
  IGDB_IMAGE_SIGNING_KEY?: string;
  /** Secret, optional: Steam Web API key, sent with Global popularity reads when set. */
  STEAM_WEB_API_KEY?: string;
  DB: D1Database;
  DATA: R2Bucket;
  REFRESH_QUEUE: Queue;
  METERING: AnalyticsEngineDataset;
  LIMITER: DurableObjectNamespace<AccountLimiter>;
  /** Workers rate limit on D1 lookups of uncached key ids, per client IP. */
  AUTH_LIMITER?: RateLimit;
  IMAGE_LIMITER: RateLimit;
  IMAGE_MIRROR: DurableObjectNamespace<IgdbImageMirror>;
  BUILD_COMMIT: string;
  /** `test` on local and staging, `live` on production. Keys carry it and must match. */
  KEY_ENV: "test" | "live";
  /** Analytics Engine dataset bound to METERING, for SQL readback. */
  METERING_DATASET: string;
  /** Cloudflare account that owns the dataset, for SQL readback. */
  CF_ACCOUNT_ID?: string;
  /** Secret: Cloudflare API token with Account Analytics Read only. */
  CF_ANALYTICS_TOKEN?: string;
  /** Secret: SHA-256 hex of the operator token for /v1/admin. Unset disables admin routes. */
  ADMIN_TOKEN_SHA256?: string;
  /** Secret: Stripe TEST secret key (sk_test_/rk_test_). Live keys are refused in code. */
  STRIPE_SECRET_KEY?: string;
  /** Secret: Stripe webhook signing secret (whsec_). */
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_STARTER?: string;
  STRIPE_PRICE_PRO?: string;
  STRIPE_PRICE_BUSINESS?: string;
  /** Secret: signs ingest work tickets. Worker only; collectors never hold it. */
  INGEST_TICKET_SECRET?: string;
  /** Secrets: one collector key per home-line store (`INGEST_KEY_EPIC`). Unset disables that ingest. */
  [collectorKey: `INGEST_KEY_${string}`]: string | undefined;
}
