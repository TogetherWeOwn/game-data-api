# Fast rollback

How to put an environment back on the Worker version it ran before the latest deploy, in minutes, instead of a forward revert through staging. Without it, a bad opening-day build could only be answered with a new main commit shipped through a nightly and a stable release.

## When to use it

A deploy broke something users see (errors, wrong prices, closed Checkout) and the fix is not ready. The rollback changes only the Worker version. It does not touch D1, R2, Queues or any secret, so use it when the database still works under the older code. A rollback is itself a production change: record it with the release it reverts.

## Run it

1. Actions, **Rollback**, _Run workflow_ on `main`, choose `staging` or `production`. The `production` job waits for the same required reviewer and main-only rule as a deploy.
2. The job plans first and stops, with the reasons in its summary, if the rollback is not safe. It then re-reads the live version and the applied migrations, so a deploy that ran in between stops it, and runs `wrangler rollback <version id>`. It reports any secrets Wrangler restored, checks `/v1/health`, proves the Stripe webhook, sets the configured D1 replica mode and writes its timings to the summary.
3. After a production rollback, reject or cancel any pending `Deploy to production` approval of the bad commit in the Release workflow (`gh run cancel`), or approving it would deploy it again. Then merge a fix and ship it through the next nightly and stable release ([10_deployments.md](operations/10_deployments.md)).

Every deploy's job summary names its own Worker version and `BUILD_COMMIT` and the previous ones, so the target is known before it is needed. The previous version is the newest earlier 100% deployment of a different version, the one `wrangler rollback` itself would pick. Running Rollback again returns to the version you left, which is a roll forward.

## What it refuses

`scripts/rollback-safety.mjs` (`assessRollback`, unit-tested in `scripts/ci-rollback.node.mjs`) refuses when:

| Check           | Refused when                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Migrations      | The database has a migration the target commit does not ship and it is **destructive** (drops or renames, rewrites rows, an upsert, a trigger, a unique index on an existing table, a NOT NULL column without a default) or **unknown** (cannot be read, is a statement the classifier does not recognize, or inserts rows into a table that existed before it, which the older Worker may read). Only newer migrations that add tables, columns, indexes and views, and rows of the tables they create, are allowed under an older Worker. Also refused: the target expects a migration the database has not applied. |
| Durable Objects | The `migrations` tags of `wrangler.jsonc` at the live commit and the target commit differ for this environment. Cloudflare cannot roll a Durable Object across a migration.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Replica mode    | The D1 read replication mode cannot be read, or `D1_READ_REPLICATION` is not `auto` or `disabled`. A mode that differs from the configured one is reset after verification, as in a deploy.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Identity        | The live or target version carries no `BUILD_COMMIT`, the target is the live version or runs the same commit (the plan skips such earlier versions, for example from a rerun deploy, and takes the newest one with a different commit), or traffic is split between versions. When `/v1/health` answers with a commit that differs from the live version's, a deploy may be running and the plan refuses. A health route that is down or erroring does not block a rollback: the live version comes from the deployment history.                                                                                       |

A refusal means roll forward with a fixed commit. There is no override input.

## What it keeps and what it changes

The earlier version carries the vars and secrets it was deployed with, so a rollback also restores any secret rotated since then. Wrangler asks for confirmation when a secret changed, and CI answers yes, so the job lists the restored names in its summary and fails when there are any, or when the list cannot be read: nothing re-checks a restored secret, not even the Stripe pair, because the webhook proof row is keyed on the deploy id and secrets the rollback restores together and reads as already verified. Rotate the secret again or roll forward. The Stripe step still confirms that the restored Worker serves a verified webhook for its own deploy: the job fails unless `/v1/health` reports the target `commit` and `billing.webhook: verified` (or billing off where no Stripe key is set). The workflow never calls `wrangler secret put`, and it runs no migration and deploys no code.

It serializes with other rollbacks of the same environment but not with deploys: a production deploy waiting for approval would otherwise hold a rollback back during an incident.

## Measuring it

The job summary records the seconds from job start to the rollback being issued, to the target commit serving with the webhook verified, and to the end. The clock starts when the job starts, after any approval; the approval wait is the gap between the run's creation and the job's start. Target: five minutes or less. Rehearsals on shared staging are recorded in a receipt under `docs/`.
