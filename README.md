# Game Data API

A standalone Cloudflare Worker for official-store prices, game catalog data and Global game rankings.

## Local development

Use Node.js 24 and run the local D1 migration before starting the Worker.

```sh
npm ci
npm run db:migrate:local
npm run dev
```

`GET /v1/health` returns the API version, commit and D1 reachability. It returns HTTP 503 when it cannot read the schema version. JSON errors have an `error` object with `code`, `message` and `referenceId`. The `X-Request-Id` header carries the same reference.

## Accounts, keys and limits

The full contract is `GET /v1/openapi.json` (OpenAPI 3.1).

- **Keys** look like `gda_test_<id>_<secret><crc>` (`gda_live_` on production). The 16-character id is public and is the key's prefix in listings. The CRC lets the Worker reject typos and random strings without touching D1. Only SHA-256 of the full key is stored, and it is compared in constant time. The secret is returned once on create or rotate. Send it as `Authorization: Bearer <key>` or `X-API-Key`. Query strings are never read.
- **Lifecycle:** `POST /v1/keys`, `GET /v1/keys`, `POST /v1/keys/{id}/rotate` (the old key works for `graceSeconds`, 24 h by default) and `DELETE /v1/keys/{id}`. An account can have at most 10 active keys, and a rotated key still in its grace period does not count. A key can be rotated only after its own predecessor's grace has ended. Revoking a replacement also ends its predecessor's grace. Every credential change re-checks the calling key and account in the same D1 statement. A revoked or expired key stops working everywhere within 10 seconds, or 30 seconds if the limiter could not be told.
- **Unknown keys:** D1 lookups of key ids an isolate has not cached are rate limited per client IP (`429 too_many_auth_attempts`), so random well-formed keys cannot flood D1.
- **Plans** (`GET /v1/plans`) set a per-key requests-per-minute limit and a per-account monthly quota (UTC calendar month). Admins can set per-account overrides for custom contracts. `internal` is TWO web's plan. It is metered like any other plan and carries the `display` entitlement.
- **Enforcement:** each account has one `AccountLimiter` Durable Object that holds the exact counters. A Worker isolate leases a few units at a time (slow start from 1, up to 100) and spends them from memory, so a typical request does no network I/O and no D1 write. A grant never exceeds an eighth of what remains, rounded up. However many isolates send at once, the total admitted never passes the limit. Unused units go back once, against the lease that granted them, at lease expiry or on the next refill. Units held by an isolate that crashes stay counted. Account changes carry a revision, so the limiter applies only the newest one, and a lost update is repaired on the next refill.
- **Errors:** `401` (`missing_api_key`, `invalid_api_key`, `wrong_environment_key`, `api_key_revoked`, `api_key_expired`, `key_revoked`), `403` (`account_suspended`, `entitlement_required`), `429` (`rate_limited`, `quota_exceeded`) with `Retry-After`. Successful responses carry `RateLimit-*`, `X-Quota-*` and `Server-Timing: gateway;dur=<ms>`.
- **Metering:** every authenticated request writes one Analytics Engine data point. `GET /v1/usage` returns the limiter's exact monthly count and never spends quota. `?breakdown=true` reads per-route counts and p95 gateway overhead back from Analytics Engine. That needs the `CF_ANALYTICS_TOKEN` secret, a Cloudflare token with Account Analytics Read only.
- **Admin:** `/v1/admin/*` takes `Authorization: Bearer <operator token>`. The Worker holds only the token's SHA-256 (`ADMIN_TOKEN_SHA256`). Without it, admin routes return 404.
- **Billing (Stripe test mode only):** `POST /v1/billing/checkout` starts a subscription Checkout session, and `POST /v1/billing/webhook` applies signed, de-duplicated events. A plan is granted only for a paid session this deployment created. Every event re-reads the subscription's current state from Stripe and applies that, never the event payload, so delivery order does not matter. Subscription events touch only the account's current subscription, and each Checkout session links once. The event record and the account change commit in one D1 transaction. Live keys (`sk_live_`), live-mode events and live objects are refused in code and in CI. Checkout returns `503 billing_unavailable` until a test key and the `STRIPE_PRICE_*` vars are configured.

## Deployments

CI checks types, lint, Worker tests and a clean D1 migration on pull requests and pushes to `main`. On `main` it then applies staging D1 migrations, deploys that commit, and checks that live health returns HTTP 200 with the expected version and commit.

The GitHub `staging` environment is restricted to `main`. It holds the `CLOUDFLARE_ACCOUNT_ID` and `STAGING_URL` variables and the `CLOUDFLARE_API_TOKEN` secret. Worker secrets (`ADMIN_TOKEN_SHA256`, `CF_ANALYTICS_TOKEN`, and optionally `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`) are also staging environment secrets. CI uploads the ones that are set with `wrangler deploy --secrets-file`, and after health it smoke-tests the gateway. The Worker has dedicated D1, R2, Queue, Analytics Engine and Durable Object bindings. Wrangler's top-level config is for local development.

Production has its own binding names in Wrangler. Provision and pin the production resources, configure the public route, and set up the protected production workflow as part of the first production release under the release gate in AGENTS.md.
