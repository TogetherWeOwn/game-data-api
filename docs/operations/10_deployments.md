# Deployments

A merge to `main` changes nothing in production. Start a deploy of the head of `main` once its `Check` is green. Give the commit a `production-` tag of its own, then run the workflow on that tag:

```sh
tag=production-$(date -u +%Y%m%d-%H%M%S)
gh api 'repos/{owner}/{repo}/git/refs' -f ref="refs/tags/$tag" -f sha="$(gh api 'repos/{owner}/{repo}/commits/main' --jq .sha)"
gh workflow run deploy-production.yml --ref "$tag"
```

Nothing else starts `.github/workflows/deploy-production.yml` (**Deploy production**). `.github/scripts/release-gate.sh` runs before the job reads a secret and stops the run when `main` has moved on or its `Check` has not passed. Tag the new head and start again then; a rerun keeps the old commit. The deploy runs no second round of tests. A labeled pull request gets its own preview site ([below](#pull-request-previews)); there is no shared staging deploy. `release.yml` only tags the commit production serves ([03_release.md](./03_release.md)). While one deploy runs, one more can wait, and a newer one replaces it.

## D1 migrations

Once a migration is on `main`, keep its filename and SQL intact. Put corrections in a new migration. Migration safety compares the committed trees against the first parent of a pull request merge or the commit before the entire push to `main`. A missing base fails the check. Run `node scripts/check-migration-safety.mjs <base-commit>` locally with that commit available.

Edit documentation before the first statement or after a statement's terminating semicolon. Use `--` lines or closed `/* ... */` comments. Keep spacing and comments inside statements intact, including between steps of a trigger body. SQLite can use expression text as a column name and comments in a type can change how values are stored. The guard also accepts a block comment in place of the space after `DROP TABLE`.

Use UTF-8 with an optional leading BOM. The guard rejects NULs, unclosed quotes or block comments, and parenthesized parameter suffixes such as `$name(...)` that can hide semicolons. Each Git read is limited to 16 MiB.

To replace a column or table, add the new name and keep the old one working. **Deploy the release that stops using the old name to production before merging the migration that drops it.** A deploy ships everything on `main`, so merging both changes before deploying can break the Worker still serving traffic. In the drop migration, add a `-- contract:` line naming what it removes and which deployed release stopped using it.

## Environments and secrets

Each GitHub environment (`production`, and `staging` for preview sites) holds the `CLOUDFLARE_ACCOUNT_ID` variable, its URL variable (`STAGING_URL`, `PRODUCTION_URL`) and the `CLOUDFLARE_API_TOKEN` secret. Worker secrets are environment secrets too: `scripts/ci-deploy.sh` names each one it uploads and fails the deploy when a required one is missing or malformed. CI uploads the ones that are set; never set them by hand with `wrangler secret put`, because the next deploy would not carry them. The `production` environment has one protection, a deployment rule that admits only `production-*` tags and no branch. An old run of `main` that GitHub starts late cannot put an earlier version live. **Rollback** and **Stripe webhook endpoint sync** use the same environment, so for production they run on such a tag too, and for `staging` on `main`. Give each deploy token R2 object write access scoped to its bucket and `Workers R2 Storage Write` for lifecycle configuration.

## Rollback

Run the manual **Rollback** workflow on a new `production-` tag ([fast-rollback.md](../fast-rollback.md)); the next **Deploy production** run puts `main` back, so merge the fix before you start one. It refuses a target the database has moved past, runs `wrangler rollback`, and fails unless `/v1/health` reports the target commit and `billing.webhook: verified`. It deploys no code and applies no migration.

A rollback never undoes applied D1 migrations, and Cloudflare refuses rollbacks across a Durable Object class change. Otherwise fix forward, or follow the schema recovery recorded for that release (a D1 Time Travel restore to the bookmark taken before the migration). A rollback to a Worker version before the first SDK release temporarily removes the `/sdk/` routes; the files stay in R2.

**Price alert rollback.** Pause both alert queue consumers before reverting the Worker. Migration 0029 only adds tables, indexes and triggers, so the prior price writer can run with it applied. If leaving the prior Worker live, disable the trigger `price_alert_capture_drop` to stop outbox growth.

**Bulk export retention.** To roll back the retention change, first restore the Worker version that runs the hourly export pruner and confirm it runs. Then remove only `bulk-export-files-v1` from the bucket, keeping all other lifecycle rules. A Worker rollback alone leaves bucket configuration in place.

**D1 replica switch.** Set the environment variable `D1_READ_REPLICATION` to `disabled` and start **Deploy production** again to send data reads to the primary. Use it before rolling back to a Worker version whose key lookup can use a replica. Remove the override to enable replication on the next deploy.

**Switch-off (reversible, keeps quota state).** Disable the Worker's workers.dev route with the production deploy token: `POST /accounts/<account>/workers/scripts/game-data-api-production/subdomain` with `{"enabled": false}`, then check that `GET <PRODUCTION_URL>/v1/health` no longer answers. Re-enable with `{"enabled": true}`. It lasts only until the next deploy, so hold merges to `main` until the fix ships. Never use `wrangler delete` on the live production Worker: it deletes the Durable Object namespaces and resets every account's monthly usage.

## Release proofs

- **Winter Sale:** run the [bounded smoke with existing Free and Starter keys](../winter-sale-smoke.md) before the December 17 opening and again once the sale starts.
- **Price alerts:** run the Test site workflow with `verify_price_alerts` and `cleanup_after_smoke` enabled. It verifies a single HMAC-authenticated POST to a temporary receiver, checks an unchanged confirmation adds no event, and deletes the test resources.

## Pull request previews

Add the `test-site` label to a same-repository PR. **Deploy preview** builds the isolated bundle without credentials on the label and on every later push, then deploys it as `ts-game-data-api-pr<N>`. It runs from `main`'s copy of the workflow (`pull_request_target`), so a PR cannot change the deploy steps, and deploys only the validated bundle with scripts from `main`. It checks the SHA, D1 health, OpenAPI and authentication on the `*.workers.dev` URL it reports in the run summary. It provisions a separate Worker, D1, R2, queues, KV and Durable Objects, and allows up to 4,000 seed writes inside the site's 5,000-write lifetime budget. Scheduled collection, Workers AI, Analytics Engine and Checkout are off. Get a test key through the site's signup flow with a fixture address such as `tester@example.invalid`.

Removing the label or closing the PR runs **Clean up preview**, which deletes the site. The hourly **test-site-sweep** workflow retries a failed delete and also deletes sites idle over 24 hours and sites older than 72 hours. After changing the sweep, dispatch it with `selftest=true`.

For the feature proofs below, run **Test site** from `main` with `operation=deploy`, `key=pr<N>`, the full PR head SHA and the proof input, with `cleanup_after_smoke` selected. It reuses the bundle **Deploy preview** built for that head.
