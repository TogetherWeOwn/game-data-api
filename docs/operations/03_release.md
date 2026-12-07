# Release runbook

How Game Data API ships. The whole flow lives in `.github/workflows/release.yml`; this page explains the parts a person has to know or set up once.

## Channels

| Channel | Trigger                                      | What it produces                                                                                                            |
| ------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| nightly | Scheduled (`17 9 * * *`) or manual `nightly` | A prerelease tagged `vX.Y.Z-nightly.YYYYMMDD.N`, only when `main` is at least 20 hours and one commit past the last nightly |
| stable  | Push a `vX.Y.Z` tag, or manual `stable`      | The latest nightly's exact commit, promoted. Stable never ships a commit nightly has not run                                |
| preview | Manual only                                  | An untagged draft release for any branch, never published                                                                   |

Set the repository variable `PAUSE_NIGHTLY=true` to stop scheduled nightlies. Manual runs still work.

Agents may start a release themselves (a manual `nightly`, `stable` or `preview` run of `release.yml`) whenever they are working toward a specific release; it needs no separate approval. The scheduled nightly keeps its `17 9 * * *` (UTC) schedule.

## How a version is decided

The version comes from the tag. Nothing is committed before the release. The Worker reports the version committed in `package.json` (`/v1/health` `.version`), which `scripts/ci-verify.sh` and the Rollback workflow compare against `git show <commit>:package.json`, so the deploy does not stamp the tag into the build: a deployed Worker reports the last finalized stable version until `finalize` commits the next one. After a stable release, the `finalize` job commits `chore(release): prepare vX.Y.Z` to `main` as the Release App, retrying a rebase up to five times, because `main` moves while the job runs.

## One-time setup

1. Create a GitHub App with contents write on this repository. Store `RELEASE_APP_ID` and `RELEASE_APP_PRIVATE_KEY` as secrets.
2. Keep the `staging` and `production` environments with their existing variables and secrets ([10_deployments.md](./10_deployments.md#environments-and-secrets)). Restrict `production` to `main` and `v*` tags and keep its required reviewer: the stable run waits there before production migrations and the deploy.
3. Optional: add `DISCORD_RELEASE_WEBHOOK_URL` for announcements.

## Cutting a stable release

1. Confirm the latest nightly is healthy.
2. Run the workflow with channel `stable` (or push the tag).
3. Approve the `production` environment, then watch `Deploy to production`, `release` and `finalize`.

A nightly deploys staging; a stable release deploys the same commit to production. Neither deploys on a plain push to `main`.

## Recovering

- A failed publisher is never cancelled by a newer run. Fix the cause and re-run the failed jobs.
- A release stuck as a draft holds no tag. Delete it and start again.
- If the finalize push fails five times, make the version bump by hand with `node .github/scripts/set-release-version.cjs X.Y.Z`.
