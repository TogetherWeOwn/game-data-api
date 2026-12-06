# Deployments

Game Data API deploys through `.github/workflows/release.yml` ([03_release.md](./03_release.md)). A scheduled or manual **nightly** deploys staging. A **stable** release promotes the latest nightly's commit to production after approval in the `production` environment. Both runs first pass the same lint, typecheck, test and build checks as pull requests.

## What a deploy does

Each deploy job builds, packs and verifies the TypeScript SDK, then runs `scripts/ci-deploy.sh <env>`, which:

1. checks the 100,000-row D1 budget of pending migrations and the three-day `exports/v1/files/` lifecycle rule on the DATA bucket,
2. uploads the verified SDK tarball, its OpenAPI snapshot and `SHA256SUMS` to the environment's R2 bucket (`sdk/` prefix, outside any expiry rule),
3. applies D1 migrations and runs `wrangler deploy --env <env>` with the environment's secrets (`--secrets-file`) and switches (`--var`), recording the previous Worker version for rollback.

It then checks `/v1/health` reports the expected version, commit and D1 status and smoke-tests the gateway (`scripts/ci-verify.sh`), proves the Stripe webhook verifies under the deployed secret (`scripts/ci-stripe-proof.sh`), enables D1 read replication, and installs the linked SDK in a fresh project. Production also checks edge rights.

Each environment serializes its deploy jobs (`game-data-api-staging`, `game-data-api-production`).

## Environments and secrets

Each GitHub environment (`staging`, `production`) holds the `CLOUDFLARE_ACCOUNT_ID` variable, its URL variable (`STAGING_URL`, `PRODUCTION_URL`) and the `CLOUDFLARE_API_TOKEN` secret. Worker secrets (`ADMIN_TOKEN_SHA256`, `CF_ANALYTICS_TOKEN`, `IGDB_CLIENT_ID`, `IGDB_CLIENT_SECRET`, `IGDB_IMAGE_SIGNING_KEY`, `INGEST_TICKET_SECRET`, `INGEST_KEY_<STORE>`, and optionally `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `STRIPE_PRICE_STARTER`/`_PRO`/`_BUSINESS`, test mode on staging, live mode on production) are environment secrets too. CI uploads the ones that are set; never set them by hand with `wrangler secret put`, because the next deploy would not carry them. Production requires `ADMIN_TOKEN_SHA256`. Give each deploy token R2 object write access scoped to its bucket and `Workers R2 Storage Write` for lifecycle configuration.

## Rollback

Run the manual **Rollback** workflow from `main` ([fast-rollback.md](../fast-rollback.md)). It refuses a target the database has moved past, runs `wrangler rollback`, and fails unless `/v1/health` reports the target commit and `billing.webhook: verified`. It deploys no code and applies no migration.

A rollback never undoes applied D1 migrations, and Cloudflare refuses rollbacks across a Durable Object class change. Otherwise fix forward, or follow the schema recovery recorded for that release (a D1 Time Travel restore to the bookmark taken before the migration). A rollback to a Worker version before the first SDK release temporarily removes the `/sdk/` routes; the files stay in R2.

**Price alert rollback.** Pause both alert queue consumers before reverting the Worker. Migration 0029 only adds tables, indexes and triggers, so the prior price writer can run with it applied. If leaving the prior Worker live, disable the trigger `price_alert_capture_drop` to stop outbox growth.

**Bulk export retention.** To roll back the retention change, first restore the Worker version that runs the hourly export pruner and confirm it runs. Then remove only `bulk-export-files-v1` from the bucket, keeping all other lifecycle rules. A Worker rollback alone leaves bucket configuration in place.

**D1 replica switch.** Set the environment variable `D1_READ_REPLICATION` to `disabled` and run a release to send data reads to the primary. Use it before rolling back to a Worker version whose key lookup can use a replica. Remove the override to enable replication on the next deploy.

**Switch-off (reversible, keeps quota state).** Disable the Worker's workers.dev route with the production deploy token: `POST /accounts/<account>/workers/scripts/game-data-api-production/subdomain` with `{"enabled": false}`, then check that `GET <PRODUCTION_URL>/v1/health` no longer answers. Re-enable with `{"enabled": true}`. It lasts only until the next deploy, so reject pending `production` approvals until the fix ships. Never use `wrangler delete` on the live production Worker: it deletes the Durable Object namespaces and resets every account's monthly usage.

## Release proofs

- **Winter Sale:** run the [bounded smoke with existing Free and Starter keys](../winter-sale-smoke.md) before the December 17 opening and again once the sale starts.
- **Price alerts:** run the Test site workflow with `verify_price_alerts` and `cleanup_after_smoke` enabled. It verifies a single HMAC-authenticated POST to a temporary receiver, checks an unchanged confirmation adds no event, and deletes the test resources.

## Pull request test sites

Add the `test-site` label to a same-repository PR. **Test site build** builds the isolated bundle without staging credentials on the label and on every later push. Run **Test site** from `main` with `operation=deploy`, `key=pr<N>` and the full PR head SHA. To rebuild an expired artifact, remove and reapply the label.

The deploy validates the artifact against the requested PR head and accepts only Worker JavaScript and migration SQL. It provisions a separate Worker, D1, R2, queues, KV and Durable Objects, reports the `*.workers.dev` URL, and checks the SHA, D1 health, OpenAPI and authentication. It allows up to 4,000 seed writes inside the site's 5,000-write lifetime budget. Scheduled collection, Workers AI, Analytics Engine and Checkout are off. Get a test key through the site's signup flow with a fixture address such as `tester@example.invalid`.

Record the proof, then run **Test site** with `operation=delete` and the same key, or select `cleanup_after_smoke`. The hourly **test-site-sweep** workflow deletes sites for closed PRs, sites idle over 24 hours and sites older than 72 hours. After changing the sweep, dispatch it with `selftest=true`.
