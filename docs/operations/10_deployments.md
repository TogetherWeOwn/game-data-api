# Deployments

Every merge to `main` deploys production through `.github/workflows/deploy-production.yml`, with no approval step. The merge already passed the `Check` job, so the deploy runs no second round of tests. **Deploy production** can also be run by hand on `main` to redeploy its head; re-running an old run would redeploy that run's older commit, so start a new one. A labeled pull request gets its own preview site ([below](#pull-request-previews)); there is no shared staging deploy. `release.yml` only tags the commit production serves ([03_release.md](./03_release.md)). When several merges land while one deploys, only the newest waits, so production ends on the latest `main`.

## Environments and secrets

Each GitHub environment (`production`, and `staging` for preview sites) holds the `CLOUDFLARE_ACCOUNT_ID` variable, its URL variable (`STAGING_URL`, `PRODUCTION_URL`) and the `CLOUDFLARE_API_TOKEN` secret. Worker secrets are environment secrets too: `scripts/ci-deploy.sh` names each one it uploads and fails the deploy when a required one is missing or malformed. CI uploads the ones that are set; never set them by hand with `wrangler secret put`, because the next deploy would not carry them. The `production` environment has one protection, a deployment branch policy that admits only `main`. Give each deploy token R2 object write access scoped to its bucket and `Workers R2 Storage Write` for lifecycle configuration.

## Rollback

Run the manual **Rollback** workflow from `main` ([fast-rollback.md](../fast-rollback.md)); the next merge or **Deploy production** run puts `main` back, so merge the fix first or soon after. It refuses a target the database has moved past, runs `wrangler rollback`, and fails unless `/v1/health` reports the target commit and `billing.webhook: verified`. It deploys no code and applies no migration.

A rollback never undoes applied D1 migrations, and Cloudflare refuses rollbacks across a Durable Object class change. Otherwise fix forward, or follow the schema recovery recorded for that release (a D1 Time Travel restore to the bookmark taken before the migration). A rollback to a Worker version before the first SDK release temporarily removes the `/sdk/` routes; the files stay in R2.

**Price alert rollback.** Pause both alert queue consumers before reverting the Worker. Migration 0029 only adds tables, indexes and triggers, so the prior price writer can run with it applied. If leaving the prior Worker live, disable the trigger `price_alert_capture_drop` to stop outbox growth.

**Holding price alerts.** Never hold alerts to verify a rollout: a held drop that waits past its delivery day is lost. A candidate build is verified in isolation instead. It replays the live build's captured readings into its own database, with no alert queue, and its drops must match a replay on the known-good build, while the live build keeps delivering. Capture stops for good at its row cap (`CAPTURE_ROWS` in `src/prices/capture.ts`), so finish that verification before `SELECT MAX(seq) FROM price_input_capture` reaches it. Hold alerts only to recover from a build that already wrote bad prices. Insert the hold row with `wrangler d1 execute DB --env production --remote --command "INSERT INTO price_alert_hold (id, since, reason) VALUES (1, unixepoch() * 1000, 'why')"`, read it back with `SELECT since FROM price_alert_hold`, and only then take the recovery's starting export. The insert fails until migration 0054 is applied, so no hold is in force before it. Drops raised before the row, and deliveries already made, still go out. Each drop raised while it exists waits until a recovery pass verifies it. The pass replaces a product's held drops with the verified ones, each under an id derived from its contents, and records each id in `price_alert_release` in the same batch, so a pass can be rerun, overlap another, or follow one whose answer was lost without queuing a drop twice. A held drop must be released within a day of its observation time, or it expires unsent. End the hold with `DELETE FROM price_alert_hold`, then run a last pass for drops still held. A Rollback target needs migration 0054, so the planner refuses older versions.

**Bulk export retention.** To roll back the retention change, first restore the Worker version that runs the hourly export pruner and confirm it runs. Then remove only `bulk-export-files-v1` from the bucket, keeping all other lifecycle rules. A Worker rollback alone leaves bucket configuration in place.

**D1 replica switch.** Set the environment variable `D1_READ_REPLICATION` to `disabled` and start **Deploy production** on `main` to send data reads to the primary. Use it before rolling back to a Worker version whose key lookup can use a replica. Remove the override to enable replication on the next deploy.

**Switch-off (reversible, keeps quota state).** Disable the Worker's workers.dev route with the production deploy token: `POST /accounts/<account>/workers/scripts/game-data-api-production/subdomain` with `{"enabled": false}`, then check that `GET <PRODUCTION_URL>/v1/health` no longer answers. Re-enable with `{"enabled": true}`. It lasts only until the next deploy, so hold merges to `main` until the fix ships. Never use `wrangler delete` on the live production Worker: it deletes the Durable Object namespaces and resets every account's monthly usage.

## Release proofs

- **Winter Sale:** run the [bounded smoke with existing Free and Starter keys](../winter-sale-smoke.md) before the December 17 opening and again once the sale starts.
- **Price alerts:** run the Test site workflow with `verify_price_alerts` and `cleanup_after_smoke` enabled. It verifies a single HMAC-authenticated POST to a temporary receiver, checks an unchanged confirmation adds no event, and deletes the test resources.

## Pull request previews

Add the `test-site` label to a same-repository PR. **Deploy preview** builds the isolated bundle without credentials on the label and on every later push, then deploys it as `ts-game-data-api-pr<N>`. It runs from `main`'s copy of the workflow (`pull_request_target`), so a PR cannot change the deploy steps, and deploys only the validated bundle with scripts from `main`. It checks the SHA, D1 health, OpenAPI and authentication on the `*.workers.dev` URL it reports in the run summary. It provisions a separate Worker, D1, R2, queues, KV and Durable Objects, and allows up to 4,000 seed writes inside the site's 5,000-write lifetime budget. Scheduled collection, Workers AI, Analytics Engine and Checkout are off. Get a test key through the site's signup flow with a fixture address such as `tester@example.invalid`.

Removing the label or closing the PR runs **Clean up preview**, which deletes the site. The hourly **test-site-sweep** workflow retries a failed delete and also deletes sites idle over 24 hours and sites older than 72 hours. After changing the sweep, dispatch it with `selftest=true`.

For the feature proofs below, run **Test site** from `main` with `operation=deploy`, `key=pr<N>`, the full PR head SHA and the proof input, with `cleanup_after_smoke` selected. It reuses the bundle **Deploy preview** built for that head.
