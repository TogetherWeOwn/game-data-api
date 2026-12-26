# Release runbook

How Game Data API ships. Production deploys on its own: every merge to `main` runs `.github/workflows/deploy-production.yml`, unless it changes only files in that workflow's `paths-ignore` ([10_deployments.md](./10_deployments.md)). `.github/workflows/release.yml` only tags what is live, so a version number points at a commit that is serving traffic.

## Channels

| Channel | Trigger                                      | What it produces                                                                                                                                                        |
| ------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| nightly | Scheduled (`17 9 * * *`) or manual `nightly` | A prerelease tagged `vX.Y.Z-nightly.YYYYMMDD.N` on the commit production's `/v1/health` reports, only when it is at least 20 hours and one commit past the last nightly |
| stable  | Push a `vX.Y.Z` tag, or manual `stable`      | A release of the latest nightly's commit, or of the tagged commit. It deploys nothing                                                                                   |
| preview | Manual only                                  | An untagged draft release for any branch, never published                                                                                                               |

Set the repository variable `PAUSE_NIGHTLY=true` to stop scheduled nightlies. Manual runs still work.

## How a version is decided

The version comes from the tag. Nothing is committed before the release. The Worker reports the version committed in `package.json` (`/v1/health` `.version`), which `scripts/ci-verify.sh` and the Rollback workflow compare against `git show <commit>:package.json`, so a deployed Worker reports the last finalized stable version until the next version pull request merges. After a stable release, the `finalize` job pushes the version to the branch `release/record-<tag>` and opens the pull request `chore(release): prepare <tag>`. `main` records the version once that pull request merges. That merge deploys like any other.

## One-time setup

1. Keep **Allow GitHub Actions to create and approve pull requests** on under Settings > Actions > General. `finalize` opens the version pull request with the workflow's own token, so it needs no app or key.
2. Keep the `production` environment with its variables and secrets ([10_deployments.md](./10_deployments.md#environments-and-secrets)). Its only protection is a deployment branch policy that admits `main`; it has no required reviewer and no wait timer.
3. Set the repository variable `PRODUCTION_URL` to the production Worker URL. A nightly reads the live commit from its `/v1/health`.
4. Optional: add `DISCORD_RELEASE_WEBHOOK_URL` for announcements.

## Cutting a stable release

1. Confirm production is healthy on the commit you want to name.
2. Run the workflow with channel `stable` (or push the tag), then watch `release` and `finalize`.

## Merging the version pull request

After a stable release, open the pull request that `finalize` prints.

1. Select **Approve workflows to run**. GitHub holds CI because a workflow opened the pull request, and drops the held runs after 30 days.
2. Review and merge it like any other change. If `main` already records a later version, close it instead.

## Recovering

- A failed production deploy never blocks the next merge. Fix forward, or start **Deploy production** on `main` (`workflow_dispatch`) once the cause is gone. Never re-run an old run: it redeploys that run's older commit.
- To put an earlier commit back quickly, use the Rollback workflow ([fast-rollback.md](../fast-rollback.md)), then merge the fix or a revert.
- A failed publisher is never cancelled by a newer run. Fix the cause and re-run the failed jobs.
- A release stuck as a draft holds no tag. Delete it and start again.
- If `finalize` fails, re-run the failed jobs. It picks up the branch and pull request it already made. If it reports that the branch holds other changes, delete or rename that branch first.
