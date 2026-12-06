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

Open `/docs#quick-start` for curl, TypeScript and Python examples. The full contract is `GET /v1/openapi.json` (OpenAPI 3.1). The [TypeScript client](packages/client/README.md) builds from that contract.

- **Keys** look like `gda_test_<id>_<secret><crc>` (`gda_live_` on production). The 16-character id is public and is the key's prefix in listings. The CRC lets the Worker reject typos and random strings without touching D1. Only SHA-256 of the full key is stored, and it is compared in constant time. The secret is returned once on create or rotate. Send it as `Authorization: Bearer <key>` or `X-API-Key`. Query strings are never read.
- **Lifecycle:** `POST /v1/keys`, `GET /v1/keys`, `POST /v1/keys/{id}/rotate` (the old key works for `graceSeconds`, 24 h by default) and `DELETE /v1/keys/{id}`. An account can have at most 10 active keys, and a rotated key still in its grace period does not count. A key can be rotated only after its own predecessor's grace has ended. Revoking a replacement also ends its predecessor's grace. Every credential change re-checks the calling key and account in the same D1 statement. A revoked or expired key stops working everywhere within 10 seconds, or 30 seconds if the limiter could not be told.
- **Unknown keys:** D1 lookups of key ids an isolate has not cached are rate limited per client IP (`429 too_many_auth_attempts`), so random well-formed keys cannot flood D1.
- **Recovery:** If you lose your keys, request an email sign-in link at `/signup` and open it in the browser you used to request it. At the active key limit, choose which key to revoke and receive its replacement. Your other keys, existing rotation deadlines and plan stay in place. Recovery for existing accounts requires email delivery and is unavailable for internal or suspended accounts.
- **Plans** (`GET /v1/plans`) set a per-key requests-per-minute limit and a per-account monthly quota (UTC calendar month). Admins can set per-account overrides for custom contracts. `internal` is TWO web's plan. It is metered like any other plan and carries the `display` entitlement.
- **Bulk exports** (`GET /v1/exports/{dataset}`) are included with Pro and Business. Files contain store-attributed price drops, derived Global ranks and trends, or cross-store product ID mappings.
- **Enforcement:** each account has one `AccountLimiter` Durable Object that holds the exact counters. A Worker isolate leases a few units at a time (slow start from 1, up to 100) and spends them from memory, so a typical request does no network I/O and no D1 write. A grant never exceeds an eighth of what remains, rounded up. However many isolates send at once, the total admitted never passes the limit. Unused units go back once, against the lease that granted them, at lease expiry or on the next refill. Units held by an isolate that crashes stay counted. Account changes carry a revision, so the limiter applies only the newest one, and a lost update is repaired on the next refill.
- **Errors:** `401` (`missing_api_key`, `invalid_api_key`, `wrong_environment_key`, `api_key_revoked`, `api_key_expired`, `key_revoked`), `403` (`account_suspended`, `entitlement_required`), `429` (`rate_limited`, `quota_exceeded`) with `Retry-After`. Successful data responses carry `RateLimit-*`, `X-Quota-*` and `Server-Timing: gateway;dur=<ms>`.
- **Metering:** every authenticated request writes one Analytics Engine data point. Account, usage, key management and checkout requests are nonbillable and share a rate limit of 120 requests per minute per account. `GET /v1/usage` returns requests used this month (which only grows), requests held in unsettled leases (`reserved`), available quota and the UTC reset time. `?breakdown=true` reads per-route counts and p95 gateway overhead back from Analytics Engine. That needs the `CF_ANALYTICS_TOKEN` secret, a Cloudflare token with Account Analytics Read only.
- **Admin:** `/v1/admin/*` takes `Authorization: Bearer <operator token>`. The Worker holds only the token's SHA-256 (`ADMIN_TOKEN_SHA256`). Without it, admin routes return 404.
- **Signup funnel:** `GET /v1/admin/funnel` returns aggregate counters for UTC signup days in the last 90 days. `signupAttempts` counts accepted new-account link requests, including repeats and links that fail delivery. `keysIssued` counts new self-serve accounts with their first key. `firstCalls` counts accounts with a successful 2xx data API response, excluding dashboard and key management. `paidPlans` counts first Stripe-granted upgrades from Free. `activatedAndPaid` counts accounts that reached both milestones in either order. Later milestones accrue to the original signup day. Measurement starts with new signups after deployment. Account milestones are removed on account deletion, and anonymous attempt totals remain.
- **Weekly scorecard** at `GET /v1/admin/scorecard` combines signup conversion, gross Stripe MRR by plan, progress toward $5,000/month and the latest attributable cost window. See the [operator scorecard runbook](docs/operator-scorecard.md).
- **Billing (Stripe):** `POST /v1/billing/checkout` starts a subscription Checkout session, and `POST /v1/billing/webhook` applies signed, de-duplicated events. A plan is granted only for a paid session this deployment created. Every event re-reads the subscription's current state from Stripe and applies that, never the event payload, so delivery order does not matter; every account write is conditional on the revision read before its Stripe read, and a write that lost a race with a parallel event reads Stripe again, so a stale plan never lands. One entitlement rule covers the first link and every later event: a downgrade, the same plan or an ended subscription applies as Stripe shows it, but a higher plan than the one already paid for (the Checkout's plan at first link, the account's plan after) applies only once Stripe has collected that price (subscription active, latest invoice paid with a charge, not a credit, for it), so never while `past_due` or trialing, nor for a proration Stripe defers to renewal; `invoice.paid` re-reads the subscription, so a renewal that bills a deferred upgrade applies it when paid. A paid session links its subscription even if the price changed before its event arrived; a price that maps to no plan grants nothing and is logged (`billing_unmapped_price`). A failed delayed payment (`checkout.session.async_payment_failed`) fulfils the session if Stripe already collected it on retry, else voids its invoice and cancels the unpaid subscription in Stripe, freeing the account for a new Checkout; if the subscription billed anything newer, before or during the void, it is left for a person (`billing_failed_checkout_needs_reconciliation`). The session is held (`expires_at = -1`) from just before the cancel until a Stripe read confirms nothing newer was billed; a held session blocks new Checkout (`409 checkout_on_hold`) until support releases it (`expires_at = 0`). Subscription events touch only the account's current subscription, and each Checkout session links once. The event record and the account change commit in one D1 transaction. Each environment has one Stripe mode, like its API keys: test keys on local and staging, live keys (`sk_live_`/`rk_live_`) on production (`KEY_ENV=live`), enforced in code and in CI, so billing state never crosses modes. Objects and events of the other mode are never applied. Checkout opens only with both a key and a webhook secret, and only once CI's probe has verified this deploy attempt (`DEPLOY_ID`, the CI run id and attempt), Stripe key and webhook secret: the signed `checkout.session.expired` of the Checkout session CI opened for this attempt, which the Worker reads back under its own key with the matching `metadata.deploy` (`billing.webhook` in `/v1/health`; after every deploy, `scripts/ci-stripe-proof.sh` checks the endpoint is enabled and subscribed to every handled event, opens and expires a Checkout session so Stripe sends `checkout.session.expired`, and fails the job if anything is missing or nothing verifies within 5 minutes); if the endpoint lacks a handled event (the list is `scripts/stripe-webhook-events.txt`), run the manual **Stripe webhook endpoint sync** workflow for that environment, which adds only the missing events to the existing endpoint with that environment's `STRIPE_SECRET_KEY` and prints only event names, and returns `503 billing_unavailable` for a plan with no `STRIPE_PRICE_*`. An account has at most one open Checkout session (up to 35 minutes). An identical request resumes it. A different plan returns `409 checkout_pending` with `openCheckout`; to confirm a switch, send its `sessionId` as `replaceSessionId`. A replacement opens only after Stripe confirms the earlier session expired. Payments already in progress keep their settlement path. **Live switch:** set the live `STRIPE_SECRET_KEY`, the live endpoint's `STRIPE_WEBHOOK_SECRET` and the live `STRIPE_PRICE_STARTER`/`_PRO`/`_BUSINESS` together in the `production` GitHub environment and deploy; no code change. CI refuses a partial set. **Off switch:** every deploy sets `BILLING=on` only when `STRIPE_SECRET_KEY` is set, so removing the five Stripe secrets and redeploying closes new Checkout even though Wrangler keeps deployed secrets; the proof step then checks `/v1/health` reports billing off. Webhooks keep verifying and settling Checkout sessions already open and subscriptions already sold under the secrets that remain, so no payment in flight is stranded.
- **Public site and self-serve (GDA-PORTAL):** `/`, `/pricing`, `/docs` (rendered from the OpenAPI document), `/about`, `/contact`, `/terms` and `/privacy` (reviewed by the Privacy & Legal Officer; update the effective date when either document changes), `/signup` and `/dashboard`. Signup sends a single-use 30-minute link whose token is in the URL fragment (production: Cloudflare Email Service via the `SIGNUP_EMAIL` binding from `EMAIL_FROM`, with `Reply-To` and a "Questions:" line set to the contact address on every account email; local and staging: shown on the page, test keys only, and such links only create new accounts). Confirming it (a same-origin POST with a cookie-bound form nonce) creates a free account with its first key, or issues a new key on the one account registered with exactly that address. The dashboard uses the customer's own key from the browser tab to show usage, manage keys and open Checkout.

- **Customer billing portal:** existing Stripe subscribers can verify their account email from the dashboard, change their payment method, or cancel at the end of the billing period. The single-use link is scoped to the current account, customer, subscription and requesting browser. Stripe's signed subscription events settle access after cancellation. To enable the portal, set the GitHub environment variable `STRIPE_PORTAL_CONFIGURATION` to a dedicated Stripe configuration ID in that environment's mode. Enable payment-method updates and subscription cancellation (`at_period_end`, proration `none`). Disable the Stripe portal login page, customer-detail updates, subscription updates and subscription pausing. The Worker rechecks those settings when opening a session and requires the deploy's existing webhook proof. The environment also needs the email sender binding. Exercise this flow in test mode on an isolated workers.dev site with its own Stripe webhook and email binding. Clearing the configuration variable or switching billing off and redeploying removes the portal entry point and preserves webhook settlement.
- **Quota upgrades:** `GET /v1/admin/funnel` also reports `quotaUpgrades`, grouped by UTC month, source plan and quota threshold. For Starter subscribers, set `STRIPE_UPGRADE_CONFIGURATION` to a separate Stripe portal configuration in the deploy environment's mode. Enable payment-method updates and price changes with `always_invoice` proration. Offer only the Pro product and the exact `STRIPE_PRICE_PRO` price, and disable the login page, customer updates, cancellation and pausing. The Worker validates this configuration when opening the email-authorized upgrade and counts it as paid after Stripe confirms the new plan. Portal starts can receive credit for 24 hours.

## Prices

The price engine keeps official-store prices per region as integers in ISO 4217 minor units (JPY 1 = 1, USD 1.00 = 100). Steam is the first adapter (`src/prices/steam.ts`); the adapter interface is in `src/prices/types.ts`.

- **Refresh:** the hourly cron gives every tracked Steam app a daily bulk price read. Apps on sale, with a known sale ending in the next 48 h, or in the top 500 get reads every 4 h. The rest of the top 5,000 get reads every 12 h. The scheduler uses fresh Global player ranks, then fills from the daily Steam manifest. All three groups use the same official batch endpoint and supported regions. See [Store price scheduling](docs/stores.md#price-scheduling) for coverage and read counts.
- **Write only on change:** `applyOffers` (`src/prices/refresh.ts`) compares each validated offer with `price_current` and writes a `game_price_snapshot` row plus the new current row only when the price, discount, sale end or currency changed. Both writes are guarded in SQL, so a replayed or out-of-order queue message writes nothing. "Checked" time is one `price_check` row per bucket, not per product.
- **Provenance:** every price carries its store, `source_route` (`store_api`, `scrape` or `affiliate_feed`), `fetch_step` (`direct` or `home_proxy`), `api_sellable`, the fetch time and `source_ref`, the R2 key of the raw store response it was parsed from.
- **Validation:** an entry is rejected, not stored, when its currency is not the region's, its amount is not exact in minor units, the discount is inconsistent, or the number disagrees with the store's own display string. A batch under 80 % parseable, HTTP 403/429/503 or a non-JSON body counts as a block: the store backs off 15 min, then 1 h, then 6 h, and a clean read resets it.
- **History archive:** each day's changes are exported to R2 as `history/<store>/YYYY/MM/DD.ndjson`.

Price routes are API-key routes (`Authorization: Bearer gda_...`): metered and rate limited like every `/v1` key route. `/v1/prices/status` needs the operator token.

| Route | Returns |
|---|---|
| `GET /v1/prices/steam/{appid}[?region=us]` | Current price per region, `checkedAt`, `changedAt`, all-time / 12-month / 3-month lows, provenance. A price not confirmed for 72 h is `stale` and has no amount. |
| `GET /v1/prices/steam/{appid}/history?region=us` | Recorded public price changes, newest first, up to the plan's history depth. Pass `next` as `before` until `next` is null. |
| `GET /v1/prices/sale-calendar?region=us&store=steam` | Starter+. Official Steamworks seasonal sales with UTC windows, event IDs, states and source links. |
| `GET /v1/prices/{store}/{productId}/lows?region=us` | Paid. All-time, rolling 90-day and store sale-event lows per currency. |
| `GET /v1/games/{id}/prices/lows?region=us` | Paid. The same lows for all mapped store products and the best across stores in each currency. |
| `GET /v1/prices/steam?region=us&after=&limit=` | Current prices in appid order, keyset paged. |
| `GET /v1/prices/steam?ids=620,730,…[&region=us]` | Batch lookup: up to 100 distinct appids per call (duplicates dropped), each item the `/v1/prices/steam/{appid}` body, in request order. Untracked or malformed ids are items with `prices: null` and `error: "not_tracked"` / `"invalid_product_id"`, not a failed call. One D1 round trip, and one metered unit per call (not weighted by id count). |
| `GET /v1/prices/status[?days=7]` | Store calls, products checked, changes and D1 rows written per day; route health; freshness per region; each store's canary (runs, streak, gate, last failure text). |
| `GET /v1/prices/status?view=stores` | One operator health record per store with the current price route, last canary pass, last successful refresh, home-line read attempts and refresh success rate for the UTC day, and the 24-hour price freshness state. |
| `GET /v1/catalog/mappings/status` | Per store: products priced in any region, how many map to a catalog game, and how many wait on the review list. Operator token. |
| `GET /v1/catalog/mappings/review/:store[?after=]` | Products a title left between several catalog games, with the candidates. Never applied automatically. Operator token. |

Price history has 7 days on Free, 90 on Starter, 365 on Pro, and all recorded public changes on Business. History excludes affiliate feeds and returns an empty page when a tracked product has no public changes in the plan window. The same depth applies in MCP.

Current-price low summaries are available on every plan. The dedicated paid lows endpoints use the full recorded history for all-time lows and the latest started sale per store and region by default. Pass an active or historical calendar ID with `event` to select that sale. Comparisons stay within one region and currency, and each low names and links the store where it was observed.

The sale calendar requires a region and accepts optional `store`, `state`, `from` and `to` filters. Events overlap a UTC date range starting 90 days ago by default and spanning at most 366 days. Narrow the date range or filters when `truncated` is true. An event with `region: null` applies to every region supported by its store. Its state is `upcoming` before the opening instant, `active` from opening until close, `historical` from close onward, or `cancelled` if withdrawn. A sale window describes store timing. The lows routes report only tracked observations in the requested region and currency.

For cross-store prices, resolve a catalog ID with one of the catalog routes below.

| Route | Returns |
|---|---|
| `GET /v1/games/{id}/prices?region=us` | Current offers, historical lows, and the cheapest offer per region and currency. Omit `region` for all regions. |
| `POST /v1/games/prices` | Batch offers for up to 100 catalog IDs. Send `ids` and one lowercase `region` such as `us` in the JSON body. |
| `GET /v1/deals?region=us&currency=USD` | Current discounts. Pass `next` as `cursor` to continue. An offer can have `gameId: null` while its store product is unmapped. |

`GDA_API_KEY=<key> node scripts/verify-steam-sample.mjs --api <base URL>` compares a random sample of served prices against Steam's live single-app store JSON and exits non-zero on any mismatch.

## Price-drop webhooks

Starter, Pro and Business customers can register rules with `POST /v1/price-alerts`. See [the webhook guide](https://game-data-api-production.5150.workers.dev/docs#price-alerts), [the runnable receiver quickstart](https://game-data-api-production.5150.workers.dev/docs#price-alert-receiver), and `/v1/openapi.json` for the request, event and delivery-log schemas.

| Plan | Rules per API key | New events per API key per UTC day |
|---|---:|---:|
| Starter | 5 | 100 |
| Pro | 25 | 500 |
| Business | 100 | 2,000 |

Supply the public HTTPS callback, a lowercase region such as `us`, uppercase currency such as `USD`, and a catalog `gameId`, store, or both. `dropPercent` compares the new final price to the previous observed final price. `targetMinor` fires on a move from above to at or below the target, in currency minor units. First observations, repricing to the same amount, and prices in another currency do not qualify.

Store the returned signing secret and verify ownership before the rule starts collecting events. Serve the registration challenge in `X-GDA-Webhook-Challenge` at `GET /.well-known/gda-price-alerts/{id}` on the callback's origin, then call `POST /v1/price-alerts/{id}/verify`. The callback must use default-port HTTPS and cannot include a query, fragment or credentials.

The callback receives a `price.drop` event backed by two sellable price observations, with the store product ID, store link and our mapped game ID when present. Compute the hex HMAC-SHA256 of `<X-GDA-Timestamp>.<raw request body>` using the signing secret as UTF-8 bytes and compare it to `X-GDA-Signature` after the `v1=` prefix. Validate the Unix-seconds timestamp before processing and deduplicate by the signed body's `id`. Return a 2xx quickly. Failed requests retry up to three times with the same ID and body, then go to the dead-letter queue. A timeout can repeat a POST that reached the receiver.

`GET /v1/price-alerts/deliveries` shows events and the latest attempt result for 30 days. Follow `nextCursor` for older entries. Once the daily cap is reached, extra matches are skipped until midnight UTC. A rules list and its log are scoped to the key that registered them. Re-create the rules with a replacement key before retiring the previous key. Downgrading to Free, suspending the account, revoking the key or deleting the rule stops future attempts.

## Deployments

CI checks types, lint, Worker tests and a clean D1 migration on pull requests and pushes to `main`. On `main` it then applies staging D1 migrations, deploys that commit, checks that live health returns HTTP 200 with the expected version, commit and D1 status, and smoke-tests the gateway (`scripts/ci-deploy.sh`, `scripts/ci-verify.sh`).

The same run's `production` job then waits for approval in the GitHub `production` environment (required reviewer, `main` only). It runs only when that run deployed the same commit to staging, and it refuses to deploy if `main` has moved since, unless the release owner pinned that exact reviewed SHA with the lightweight `production-release` tag and `main` still contains it. The tag is read when each job runs. Create it before the next `main` push reaches its `production-candidate` job (and, if `main` moves while the SHA is still verifying, before its verify job finishes); verify, staging and production accept the pinned SHA while `main` contains it. If the run was cancelled, re-run it after tagging. Delete the tag after its production job completes. Approve it only after the release gate in AGENTS.md is recorded for that commit; reject superseded pending runs. It applies production D1 migrations, deploys, and runs the same health and smoke checks against production.

To put an environment back on its previous Worker version without a forward revert, run the manual **Rollback** workflow on `main` ([docs/fast-rollback.md](docs/fast-rollback.md)).

CI packs and checks the TypeScript SDK on Node.js 24. Staging and production use the same verified CI artifact. Each deploy uploads the tarball, its customer OpenAPI snapshot and `SHA256SUMS` to that environment's R2 bucket before linking them from `/docs#typescript-client`. The URLs include the SHA-256 of `SHA256SUMS`, so later deploys preserve older install URLs. Give each deploy token R2 object write access scoped to that environment's bucket. Keep the `sdk/` prefix outside any R2 expiry policy. The post-deploy check downloads the linked files, verifies their checksums, and installs the tarball in a fresh project.

**Winter Sale release proof.** Run the [bounded smoke with existing Free and Starter keys](docs/winter-sale-smoke.md) before the December 17 opening and again once the sale starts.

**Price alert release proof.** Run the Test site workflow with `verify_price_alerts` and `cleanup_after_smoke` enabled. The proof uses a previous Steam US observation from staging, puts a game rule on the catalog game that owns that app, reads its sale price again through the isolated Worker and Queue in the HOT shard job the scheduler plans for a watched app, and verifies a single HMAC-authenticated POST to a temporary workers.dev receiver. It repeats the live read to check that an unchanged confirmation adds no event. The workflow deletes and verifies removal of the test resources.

**Price alert rollback.** Pause both alert queue consumers before reverting the Worker. Migration 0029 only adds tables, indexes and triggers, so the prior price writer can run with it applied. If leaving the prior Worker live, disable the trigger `price_alert_capture_drop` to stop outbox growth. Rehearse schema recovery on local D1 from a pre-migration snapshot. Keep the protected deployment's Time Travel bookmark for an actual schema rollback.

Each GitHub environment (`staging`, `production`) holds the `CLOUDFLARE_ACCOUNT_ID` variable, its URL variable (`STAGING_URL`, `PRODUCTION_URL`) and the `CLOUDFLARE_API_TOKEN` secret. Worker secrets (`ADMIN_TOKEN_SHA256`, `CF_ANALYTICS_TOKEN`, `IGDB_CLIENT_ID`, `IGDB_CLIENT_SECRET`, `IGDB_IMAGE_SIGNING_KEY`, `INGEST_TICKET_SECRET`, `INGEST_KEY_<STORE>`, and optionally `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `STRIPE_PRICE_STARTER`/`_PRO`/`_BUSINESS`, test mode on staging, live mode on production) are environment secrets too. CI uploads the ones that are set with `wrangler deploy --secrets-file`; never set them by hand with `wrangler secret put`, because the next deploy would not carry them. Production requires `ADMIN_TOKEN_SHA256`. Each environment has dedicated D1, R2, Queue, Analytics Engine and Durable Object bindings, pinned in `wrangler.jsonc`. Wrangler's top-level config is for local development.

### Pull request test sites

Add the `test-site` label to an eligible same-repository PR and wait for **Test site build** to pass. Later pushes build the new PR head in CI's `test-site-build` job. Run **Test site** from `main` in Actions with `operation=deploy`, `key=pr<N>` and the full PR head SHA. To rebuild an expired artifact, remove and reapply the label. For a row, use a lowercase alphanumeric slug of up to 38 characters and optionally give the PR number and SHA. A row without a PR uses the workflow's `main` commit.

The PR build runs in the pull-request workflow. The deploy workflow validates its artifact against the requested PR head and accepts only Worker JavaScript and migration SQL. The deploy job uses the protected staging credentials to provision resources and derives separate signing secrets for each site's Worker. Shared staging credentials stay in the deploy job.

The deploy step reports the `*.workers.dev` URL and D1 database ID and checks the requested SHA, D1 health, OpenAPI and authentication. The site has its own Worker, D1, R2, queues, KV and Durable Objects. The workflow replays migrations and any availability SQL fixture on local D1 before provisioning the site. It allows up to 4,000 seed writes, leaving room for smoke and webhook proofs within the site's 5,000-write lifetime budget. Obtain a test API key through the site's signup flow using a fixture address such as `tester@example.invalid`. The test-site Worker accepts bulk-export jobs over the small fixture and enables only the queue work needed by the selected webhook proofs. Scheduled collection, Workers AI, Analytics Engine and Checkout are off.

Record the proof, then run **Test site** with `operation=delete` and the same key. For a single deployment and smoke proof, select `cleanup_after_smoke` to delete in the same run. The hourly **test-site-sweep** workflow dispatches cleanup in the same per-key concurrency group for closed or merged PRs, sites idle over 24 hours, or sites older than 72 hours. It fails on any test-site custom domain. After onboarding or changing the sweep, dispatch it with `selftest=true` to prove creation, reachability and deletion.

**Rollback.** `wrangler rollback <known-good version id> --env production` (the version ID recorded in the release gate before the deploy; never rely on the implicit default, which may pick an earlier faulty deployment) is safe only when the bad release applied no D1 migration and changed no Durable Object class; Cloudflare refuses rollbacks across a Durable Object class change, and a rollback never undoes applied D1 migrations. Otherwise fix forward through CI, or follow the schema recovery written down in that release's gate record (a D1 Time Travel restore to the bookmark taken before the migration).

A rollback to a Worker version before the first SDK release temporarily removes the `/sdk/` routes. The release files stay in R2, and deploying a version that serves those routes restores the pinned npm install URLs.

**Bulk export retention.** CI installs and reads back the enabled `bulk-export-files-v1` rule on the existing `DATA` bucket before uploading the Worker. Give the deploy token `Workers R2 Storage Write` for lifecycle configuration. Only `exports/v1/files/` objects become eligible at three days after upload. R2 normally deletes them within 24 hours of eligibility. Latest markers, raw responses, history archives, image mirrors and SDK artifacts are outside that prefix. Signed downloads expire after 15 minutes.

To roll back the retention change, first restore the Worker version that runs the hourly export pruner and confirm it runs. Then remove only `bulk-export-files-v1` from the bucket through the protected rollout, keeping all other lifecycle rules. A Worker rollback alone leaves bucket configuration in place.

**D1 replica switch.** The protected deploy enables replication after the Worker has pinned key
lookups to the primary and passed health and Stripe verification. Set the GitHub environment
variable `D1_READ_REPLICATION` to `disabled`
and run the protected deploy to send data reads to the primary. Use this switch before rolling
back to a Worker version whose key lookup can use a replica. Remove the override to enable
replication on the next protected deploy.

**Switch-off (reversible, keeps quota state).** Disable the Worker's workers.dev route with the production deploy token: `POST /accounts/<account>/workers/scripts/game-data-api-production/subdomain` with `{"enabled": false}`, then check that `GET <PRODUCTION_URL>/v1/health` no longer answers. Re-enable with `{"enabled": true}`. The switch-off lasts only until the next deploy: production sets `workers_dev: true`, so any deploy or rerun reopens the route. Before switching off, reject every pending `production` deployment and do not approve or rerun one until the fix is released. The Worker, its Durable Objects (per-account limits and monthly usage), the cron and the queue consumer keep running. Never use `wrangler delete` on a live production Worker: it deletes the Durable Object namespaces, which resets every account's monthly usage. It is acceptable only before the first customer key exists. Record any rollback or switch-off in the release thread.

## Game catalog

Use an API key in the `Authorization: Bearer` header for catalog requests.

| Request | Result |
| --- | --- |
| `GET /v1/games/{id}` | Game ID, slug and external IDs |
| `GET /v1/games/{id}/relationships` | Starter+. Official product IDs and attributed DLC, edition and bundle relationships for the base game. |
| `GET /v1/games/slug/{slug}` | Same lookup by slug. Historical slugs redirect with HTTP 307. |
| `GET /v1/games/external/{provider}/{externalId}` | Lookup by a store product ID. The `provider` enum in OpenAPI lists all supported providers. Direct `igdb` lookup requires the `display` entitlement. |
| `POST /v1/games/mappings` | Resolve 1–100 store product IDs across providers in one metered request on any plan. |
| `GET /v1/games/{id}/platforms` | Store-observed platforms on all keyed plans. |
| `GET /v1/games/{id}/availability` | Starter+ release states and dates by storefront, market and platform. [Availability guide](docs/availability.md) |
| `GET /v1/games/external/steam/{appId}/system-requirements` | Publisher system requirements for one pilot game. Requires Starter, Pro or Business. |
| `GET /v1/games?q=witcher&limit=20` | Case-insensitive name-prefix search with game metadata. Requires the `display` entitlement. |

Send `{"ids":[{"provider":"steam","external_id":"620"},{"provider":"gog","external_id":"1207658691"}]}`. The response has an `items` array in submission order, including duplicates. Each item echoes the submitted `provider` and `external_id` and supplies the same canonical `mapping` as single-ID lookup. An unmapped product has `mapping: null` and `error: "game_not_found"`. Invalid input, including a submitted `igdb` provider, returns HTTP 400.

Each provider maps to an array of strings so a game can have several app or product IDs. Stores IGDB has no IDs for link their products from their own listings: an ID the store lists (Steam app ID, IGDB ID) decides; otherwise the title, then the title without marks and store tags, then without its edition (an edition maps to its game; add-ons never do). When several games share the name, only one on the store's platform is taken; anything still ambiguous is left unmapped and listed for review. Each hour, while undecided review rows exist, a queue job asks a Workers AI decision model (Clef, at most 40 rows per run) to pick among a row's candidates; a pick with probability of at least 0.9 is applied, everything else stays on the review list. A decision is dropped when the product's title or candidates change. If IGDB establishes a match between independently seeded store products, previously issued catalog IDs still resolve to the matched game.

For product relationships, look up the base game by its store ID, then pass the returned ID to `/v1/games/{id}/relationships`. Initial coverage is Cyberpunk 2077 on Steam (app `1091500`) and Xbox (product `BX3M8L83BBRW`). Each edge includes its official store link, observation market and check date. An empty list means no verified edges are available for the game. [Product relationships and source evidence](docs/product-relationships.md)

The internal `display` entitlement allows title search and `?view=display` on lookups. Free and paid plans receive ID mappings with IGDB attribution. A cross-store mapping can include the `igdb` identifier alongside store IDs. When a game's IGDB page is known, the game response includes `igdb_url` for the “View on IGDB.com” link. IDs: [IGDB.com](https://www.igdb.com).

Internal display responses with IGDB data carry `attribution` with `source: "IGDB"`, `url: "https://www.igdb.com"` and `game_url` when the game's IGDB page is known. Display “Data from IGDB” with a link to IGDB and include the game's IGDB link when supplied. [IGDB](https://www.igdb.com)

The shared refresh queue seeds the keyless Steam storefront game index and GOG's public game catalog daily. Steam's legacy keyless `GetAppList` endpoint has been retired. IGDB uses bulk game and external-game queries and refreshes weekly. Staging and production each make at most one IGDB request per second with one in flight, leaving capacity for TWO web on the shared Twitch app. Steam and GOG mappings are seeded from their own listings and only join across stores when IGDB supplies the IDs. The refresh cursor and normalized page hashes live in D1. Health reports the state and mapping count from the most recent completed sweep per source.

The hourly cron checks whether today's IGDB dump probe is due. Once IGDB grants dump access, the queue streams the games, genres and platforms CSV files to R2 and imports changed metadata in resumable D1 batches. Catalog IDs and store mappings stay stable through the import. The weekly API refresh continues to apply incremental metadata and store mapping changes. Check `igdbDump` in `/v1/health` for the latest probe and import counts. Access denials and empty listings report `no access yet` once per UTC day.

Set the company's shared Twitch app credentials as Wrangler secrets named `IGDB_CLIENT_ID` and `IGDB_CLIENT_SECRET` in the relevant environment. Keep copies in the matching protected GitHub environment. Without both secrets, health reports `disabled: no credentials` for IGDB and store refreshes proceed.

The [system requirements pilot](docs/system-requirements.md) returns normalized, individually attributed publisher facts. Availability varies by title and platform.

## IGDB images

Only catalog responses with the internal `display` entitlement include signed `cover_url` and `screenshot_urls` on the API's own origin. URLs expire after 15 minutes. Show the catalog's IGDB attribution with these images. A game without a cover returns `null` for `cover_url`.

`GET /v1/img/{size}/{image_id}` verifies the URL's `expires` and `sig` parameters on every request. Missing, invalid and expired signatures return HTTP 403. The browser uses the signed URL directly. Supported sizes are `t_thumb`, `t_cover_small`, `t_cover_big`, `t_screenshot_med`, `t_720p` and `t_1080p`. The mirror fills for image IDs imported into the catalog. The edge stores a path-only JPEG entry for up to one year. Responses to clients use `Cache-Control: private, no-store`. `X-Image-Cache` reports `HIT` for an edge cache hit, `R2` for a mirror read, or `MISS` for a new mirror write. Cloudflare applies a per-IP limit of 200 edge misses per 10 seconds in each location.

Generate a distinct `IGDB_IMAGE_SIGNING_KEY` for each environment with `openssl rand -hex 32`. Use `.dev.vars` for local development and the GitHub `staging` and `production` environment secrets for deployed environments. The Worker leaves image URLs unavailable when the secret is unset.

For a staging smoke check, use a display-enabled key to request a game with both a cover and screenshots. Confirm the response includes IGDB attribution and that both URLs use the staging API origin. Fetch each image twice from the same Cloudflare location (the suffix on `CF-Ray`). Confirm HTTP 200 and `image/jpeg` on both requests and `X-Image-Cache: HIT` on the second. Strip the query string from each URL and confirm HTTP 403 even after warming the cache. Treat the signed URLs as credentials when recording results. See [the staging cache measurements](docs/cost-performance.md#igdb-image-cache-on-staging-2026-12-04) for how to count hits and estimate R2 cost.

### R2 cost per 10,000 games

Sample GETs from IGDB averaged 23.4 kB for six `t_cover_big` covers and 38.7 kB for three `t_screenshot_med` screenshots. The estimates assume one cover and, where included, three screenshots per game, with one stored rendition per image. A first fill takes one Class A write and two Class B reads, including the mirror's check for a concurrent fill. Each additional rendition has the same operation counts and its own storage footprint. Each later edge miss takes one Class B read. Every edge hit takes zero R2 operations.

| Images requested and retained | Class A for first fills | Class B for first fills | Standard storage per month |
| --- | ---: | ---: | ---: |
| 10,000 covers | 10,000 ($0.045) | 20,000 ($0.0072) | 0.234 GB ($0.0035) |
| 10,000 covers and 30,000 screenshots | 40,000 ($0.18) | 80,000 ($0.0288) | 1.39 GB ($0.021) |

Dollar figures show proportional Standard rates before billing units and account-wide allowances. Another 40,000 edge misses add $0.0144 at that rate. Both scenarios fit within the Standard monthly free tier if the account has capacity left. R2 egress is free. The first request warms each rendition on demand. [Cloudflare R2 pricing](https://developers.cloudflare.com/r2/pricing/)

## Global ranks and trends

Global ranks come from our own samples of Steam current players (`ISteamUserStats/GetNumberOfCurrentPlayers`). Each hourly cron queues two half-hour sampling slots. The 1,000 apps with the highest 24 h peak are sampled every 30 minutes, the next 1,000 hourly, and every other tracked app daily. Spare budget sweeps the catalog's Steam mappings to find apps that have players. Every slot gets an even share, at most twice the average, of what remains of a hard cap of 90,000 Steam calls a day (Valve allows 100,000 a key). Each sample chunk claims itself and reserves its calls in one D1 transaction before calling Steam, on the UTC day the calls happen, and stops at that day's end. Queue redelivery never calls again, and chunks more than 2 hours past their slot are dropped. A sample older than the stored one never overwrites it. Chart reads come out of the same daily count (at most 95,000 with charts). An app is ranked only while its latest sample is under 26 hours old. The Steam charts (Most Played, US Weekly Top Sellers) and IGDB's own popularity types (visits, want to play, playing, played; top 500 each, only with IGDB credentials) are read at most once a day. A failed chart read retries after 6 hours, with at most 2 attempts a chart a day. IGDB popularity takes the catalog refresh's IGDB lock, so the two jobs together keep to one IGDB request a second.

| Request | Result |
| --- | --- |
| `GET /v1/ranks?limit=50&offset=0` | Our rank by 24 h peak, rank change against the daily snapshots of 1 and 7 days ago (top 2,000), and the trend score |
| `GET /v1/games/{id}/rank` | A game's blended Global score and rank (`global`), its Steam player rank and trend (`ranking`), and its dated, credited official Steam chart positions (`charts`) |
| `GET /v1/charts/global-top?limit=50&offset=0` | Our Global top 1,000 by blended score, with 24 h and 7 d rank and score changes |
| `GET /v1/charts/global-trending?window=24h\|7d&limit=50` | Rising games: the largest blended score gains over the window |
| `GET /v1/ranks/status` | Operator token. Steam calls, samples and D1 rows written per day; apps per tier; catalog sweep cursor. |

The official Steam chart list URLs now return HTTP 410. Use the per-game rank request to read chart positions. See the [API changelog](CHANGELOG.md).

### Blended Global score

Every hour we write a snapshot of our Global top 1,000. Each source ranks games on its own, and a rank r in a pool of n becomes the source score 100 × (1 − ln r / ln(n + 1)): #1 scores 100, and halving a rank always adds the same amount. The Global score (0 to 100) is the weighted sum, with a missing source counted as 0:

| Source | Pool | Weight |
| --- | --- | --- |
| Steam: our rank by sampled 24 h peak players (fresh samples only) | top 2,000 | 0.55 |
| IGDB "playing" rank | top 500 | 0.15 |
| IGDB "want to play" rank | top 500 | 0.15 |
| IGDB "visits" rank | top 500 | 0.10 |
| IGDB "played" rank | top 500 | 0.05 |

Steam apps mapped to a catalog game merge with the game's IGDB ranks; a game with several Steam apps counts its best one. A Steam app with no catalog game is listed with `game_id: null`. IGDB entries count only while mapped to a catalog game and read in the last 3 days. Changes compare with the snapshots nearest before 24 h and 7 days earlier (up to 3 hours early); they are worked out when the hour is written, and `compared_to` is the snapshot actually used. A snapshot written before that was stored (the first hour after migration 0021) reports `compared_to: null`. A game outside that earlier top 1,000 has a null rank change, and its score change is measured from that list's lowest score, so it is a lower bound. A Steam app linked to a catalog game since the earlier snapshot keeps its earlier Steam-ID entry as its history. Snapshots are kept 8 days, and each hour is written once, together with its completion marker. The cron's hourly message carries its hour, and only a delivery for the exact current hour runs: anything else is dropped before any D1 work. Each upkeep step records its completion for the hour, so a retry or replay runs only unfinished steps; re-tiering records its hour in the same transaction and never runs for an hour older than the latest one done, a step that starts after its hour has ended is left to the next hour's message, the daily rank snapshot and pruning commit their claim with their writes, and a Twitch read never replaces one that started later, even an empty one, and a read whose hour ends before its first Helix call is skipped. A game's earlier rank is its best one across its own ID, its Steam apps' bare IDs and any store game merged into it. Each row's 24 h and 7 d comparison is worked out once, when its hour is written (about 6,000 D1 rows read an hour with 1,000 mapped games and both comparison snapshots; it grows with each game's Steam mappings), so chart reads never join history: a top-list page reads its own rows, and a rising page reads one row per entry from its window's partial index. Both Global charts answer 404 `chart_not_found` until the first snapshot; trending answers 200 with `compared_to: null` and no entries until a snapshot 24 h (or 7 days) old exists. Only our score, rank and changes are served; no IGDB value is ever output.

Twitch is **not** an input: Twitch's Developer Services Agreement bars selling insights derived from Twitch data. Each hour we read Twitch's top 100 categories and sum live viewers and channels over the 1,000 most-watched live streams (11 Helix calls, with the Twitch app IGDB uses, paced one a second). Those numbers appear only under `display_popularity.twitch` on `GET /v1/games/{id}/rank?view=display` with the display entitlement, credited "Live on Twitch". Live viewers older than 3 hours are not shown, and rows not refreshed for a day are dropped.

The trend compares the 24 h peak with the average daily peak of the prior 7 days. It needs 3 days of history. `change_7d_pct` is that change in percent, `score` runs from -100 to 100, and `label` is `rising` or `falling` at ±10 %.

On Starter, Pro and Business, each Steam rank and blended Global entry also includes `steam_trend`. It gives the latest successful sample time (`sampled_at`), the number of retained observations in the 24 hours ending at that sample (`sample_count_24h`), and the number of observed days in the prior seven UTC dates (`observed_days_7d`). `direction` uses the same thresholds as `trend.label` and is null with fewer than three observed days. Missing days contribute no value. A blended entry has `steam_trend: null` when it lacks an eligible Steam sample. Its Steam sample time can differ from the blended snapshot's `as_of` time. Free responses omit `steam_trend`.

Positive rank changes mean positions gained, zero means the same rank, and negative changes mean positions lost. For Steam ranks, `rank_change_1d` and `rank_change_7d` compare against the daily UTC snapshots. Equal Steam peaks are ordered by ascending app ID. A missing comparison returns null. Blended entries use the hourly snapshot comparisons described above.

Global scores and ranks, rank and score changes, trend scores and chart positions can be resold. IGDB popularity is available only with the internal `display` entitlement and `?view=display`. Use the linked “Data from IGDB” credit supplied in `attribution.igdb`.

Raw Steam player counts (now, 24 h, 7 d and 30 d peaks) are display-only and require the display entitlement and `?view=display`. Credit them “Data: Steam” with a followed link to the store page. Never imply that Valve endorses the API. When configured, the `STEAM_WEB_API_KEY` secret is sent in Steam's `x-webapi-key` header so calls count against our key.

## Bulk exports

Pro and Business include bulk exports at the listed monthly price. Send `GET /v1/exports/prices`, `/ranks` or `/mappings` with your API key. A `202` response means preparation is in progress. Repeat the request after the number of seconds in `Retry-After`. The `200` response gives you `download_url`, `expires_at`, `as_of`, the row and byte counts, and the schema version.

The [Steam price export recipe](https://game-data-api-production.5150.workers.dev/docs#steam-price-export) includes a runnable Node.js sample that keeps signed links out of logs and validates the streamed file before publishing it locally.

Download with the same API key within 15 minutes. Each link request, poll and download uses one request from the key's minute limit and account's monthly quota.

```sh
curl -H "Authorization: Bearer $GDA_KEY" "$GDA_ORIGIN/v1/exports/prices"

# Set GDA_EXPORT_URL to the full download_url from the 200 response.
curl --fail-with-body --output prices.ndjson \
  -H "Authorization: Bearer $GDA_KEY" "$GDA_EXPORT_URL"
```

| Dataset | Rows in the NDJSON file |
| --- | --- |
| `prices` | Observed Steam storefront price drops from the last seven days. The two latest observations for a mapped product and region must be sellable direct-store prices in the same currency, with a lower amount at the latest observation. Fields are `game_id`, `store`, `store_name`, `store_product_id`, `store_url`, `region`, `currency`, `exponent`, `previous_minor`, `final_minor`, `drop_minor` and `observed_at`. For current offers, use the per-game prices endpoint. |
| `ranks` | One row per entry in the Global top 1,000, using the rank, score and 24-hour and 7-day change fields from `/v1/charts/global-top`. `as_of` is the underlying ranks snapshot's time. |
| `mappings` | One row per mapped store product with `game_id`, `store` and `store_product_id`. Join datasets by our `game_id`. |

Price and mapping files refresh on demand after 20 hours and can be served for up to 24 hours. While a confirmed store-wide Steam sale is open, the price export is never a file taken before the sale started (`202` until a new one is ready), refreshes on demand after 10 minutes in the first 30 minutes of the sale, after 1 hour until 12 hours in, then after 4 hours until 48 hours in, and keeps serving the older file while the new one builds. Rank exports check hourly for a new snapshot and serve data under three hours old. Credit Game Data API and preserve the store name and unmodified link wherever you display a price. The files contain no raw IGDB fields, Steam player counts, Twitch data or affiliate-feed prices. Use is governed by the [API terms](https://game-data-api-production.5150.workers.dev/terms).
