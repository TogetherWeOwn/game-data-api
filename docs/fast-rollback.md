# Fast rollback

How to put an environment back on the Worker version it ran before the latest deploy, in minutes, instead of waiting for a forward fix to build and deploy. Without it, a bad opening-day build is answered only with another deploy.

## When to use it

A deploy broke something users see (errors, wrong prices, closed Checkout) and the fix is not ready. The rollback changes only the Worker version. It does not touch D1, R2, Queues or any secret, so use it when the database still works under the older code. A rollback is itself a production change: record it with the release it reverts.

## Run it

1. For `production`, tag the head of `main` and run **Rollback** on that tag. It starts without an approval, and its `Check` does not have to be green.

   ```sh
   tag=production-$(date -u +%Y%m%d-%H%M%S)
   gh api 'repos/{owner}/{repo}/git/refs' -f ref="refs/tags/$tag" -f sha="$(gh api 'repos/{owner}/{repo}/commits/main' --jq .sha)"
   gh workflow run rollback.yml --ref "$tag" -f environment=production
   ```

   For `staging`, run it on `main` with `-f environment=staging`. Any other ref fails and rolls nothing back.

2. Before joining the production queue, **Rollback** checks for production deploys that are running, queued or awaiting approval. Once preflight starts, it has one minute to verify the status. It fails on an active deploy or an inconclusive check. Let the deploy finish or cancel it, then retry **Rollback**.
3. The job plans the rollback and stops with the reasons in its summary if the rollback is unsafe. It then re-reads the live version and the applied migrations before running `wrangler rollback <version id>`. It reports any secrets Wrangler restored, checks `/v1/health`, proves the Stripe webhook, sets the configured D1 replica mode and writes its timings to the summary.

Cancel any queued **Deploy production** runs of the bad commit (`gh run cancel`) before starting **Rollback**. Keep production deploys paused until the rollback finishes and a fix or revert is merged. A deploy started during rollback can still publish afterward. See [production deployments](operations/10_deployments.md).

Every deploy's job summary names its own Worker version and `BUILD_COMMIT` and the previous ones, so the target is known before it is needed. The previous version is the newest earlier 100% deployment of a different version, the one `wrangler rollback` itself would pick. Running Rollback again returns to the version you left, which is a roll forward.

## What it refuses

`assessRollback` in `scripts/rollback-safety.mjs` decides, and the job summary lists each refusal with its reason. Migrations decide most refusals. The database must not have a migration the target commit does not ship that is **destructive** (drops or renames, rewrites rows, an upsert, a trigger, a unique index on an existing table, a NOT NULL column without a default) or **unknown** (cannot be read, is a statement the classifier does not recognize, or inserts rows into a table that existed before it, which the older Worker may read). Only newer migrations that add tables, columns, indexes and views, and rows of the tables they create, are allowed under an older Worker.

A refusal means roll forward with a fixed commit. There is no override input.

## What it keeps and what it changes

The earlier version carries the vars and secrets it was deployed with, so a rollback also restores any secret rotated since then. Wrangler asks for confirmation when a secret changed, and CI answers yes, so the job lists the restored names in its summary and fails when there are any, or when the list cannot be read: nothing re-checks a restored secret, not even the Stripe pair, because the webhook proof row is keyed on the deploy id and secrets the rollback restores together and reads as already verified. Rotate the secret again or roll forward. The Stripe step still confirms that the restored Worker serves a verified webhook for its own deploy: the job fails unless `/v1/health` reports the target `commit` and `billing.webhook: verified` (or billing off where no Stripe key is set). The workflow never calls `wrangler secret put`, and it runs no migration and deploys no code.

Production rollback and deploy share a concurrency group. Staging uses a separate group. If a deploy starts after preflight and takes the production lock first, the rollback job waits. When it acquires the lock, it checks again before planning. An active deploy or a change in completed production runs since preflight stops the job.

**Check the rollback job’s status in Actions.** A newer deploy can [replace a pending rollback](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency). If the job was canceled while pending, it never changed the Worker. Keep deploys paused, wait for any active deploy to finish, and confirm the live version before starting a new rollback run if still needed.

## Measuring it

The job summary records the seconds from job start to the rollback being issued, to the target commit serving with the webhook verified, and to the end. The clock starts with the rollback job. Earlier time includes queueing, preflight and environment approval. Target: five minutes or less.
