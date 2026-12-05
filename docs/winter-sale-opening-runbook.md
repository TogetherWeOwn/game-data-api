# Winter Sale opening runbook (December 17, 2026)

One page, in time order, for the Steam Winter Sale opening at **18:00 UTC**. Every step names the command, the expected value, the pass or fail rule and the file that holds the receipt. Run it from a reviewed checkout of the released commit on the ops host with Node.js 24.2 or later. The `check-sale-opening.mjs` commands print one JSON report and exit `0` for `pass`, `1` for `fail`, `3` for `pending` (not yet reachable, rerun) and `2` for a usage error.

## Setup

```sh
R=/home/ubuntu/t3-handoff/progress/private/game-data-api-sale-opening/2026-12-17
SMOKE=/home/ubuntu/secure-drop/game-data-api-winter-sale-smoke-production.env
ANALYTICS=/home/ubuntu/secure-drop/cf-game-data-api-production-analytics-ro.env
ADMIN=/home/ubuntu/t3-handoff/secrets/game-data-api/admin-production.env
mkdir -p "$R"
```

Receipts go in `$R`, one file per step as named below. The route-outcome opening receipt stays beside its baseline in `/home/ubuntu/t3-handoff/progress/private/game-data-api-sale-route-outcomes/`. A failed or pending run keeps its receipt too. Name the retry `<name>.<HHMM>.json`.

Detail for each report: [smoke and opening cohort](./winter-sale-smoke.md) · [route outcomes](./winter-sale-route-outcomes.md) · [signup readout](./go-to-market.md#steam-winter-sale-campaign) · [calendar, canary and rollback](./stores.md#store-health).

## Before 18:00 UTC (start 17:30, done by 17:55)

| # | Command | Expected | Pass / fail | Receipt |
|---|---|---|---|---|
| 1 | `node scripts/check-sale-opening.mjs health production > "$R/health-pre.json"` | `state: pass`, `commit` is the released SHA, Steam `canary.status: passing`, `cadence_hours: 6`, `sale_window` 2026-12-17T18:00:00.000Z to 2027-01-04T18:00:00.000Z with `during_hours: 1` | Fail on any `failures` entry. Also fail if `commit` is not the SHA recorded at release. Note `streak_runs` and `streak_started_at` for step 14 | `$R/health-pre.json` |
| 2 | `node --env-file=$SMOKE scripts/smoke-winter-sale.ts production pre-opening > "$R/smoke-pre-opening.json"` | Exit `0`, `ok: true`, eight results (US and GB: free price `200` priced, free lows `403 entitlement_required`, Starter lows `200`, `steam-winter-2026` `404 sale_event_not_found`) | Exit `1` is a fail, exit `2` is a key or mode error. Escalate with market, check, request ID | `$R/smoke-pre-opening.json` |
| 3 | `node --env-file=$SMOKE scripts/check-sale-opening.mjs calendar production > "$R/calendar-pre.json"` | `state: pass`, `expected: upcoming`, `steam-winter-2026` in US and GB with the same window as step 1 | Fail on `*_http_503_sale_calendar_unavailable` (switch closed), `*_event_missing` or `*_window_mismatch`. A window mismatch means the Steamworks dates moved: stop and read [Store health](./stores.md#store-health) | `$R/calendar-pre.json` |
| 4 | `node --env-file=$ADMIN scripts/check-sale-opening.mjs signups production > "$R/signups-armed.json"` | `state: pass`, `openingStatus: pending`, `signupAttempts: null` (tracking is armed and the count is not yet settled) | `signup_tracking_unavailable` fails. Tracking started after 18:00, so the opening-hours rate cannot be reported. Record it and continue | `$R/signups-armed.json` |
| 5 | `test -s /home/ubuntu/t3-handoff/progress/private/game-data-api-sale-route-outcomes/baseline.json` | File exists and holds `status: reported` | Missing: rerun `node --env-file=$ANALYTICS scripts/read-winter-sale-route-outcomes.mjs baseline` and save it there | `.../game-data-api-sale-route-outcomes/baseline.json` |
| 6 | `gh variable list --env production -R TogetherWeOwn/game-data-api` | `SALE_CALENDAR` is absent (default `on`) or `on` | `off` means the calendar is closed: rollback is in effect, do not open it during the sale without a new release | `$R/gh-variables.txt` (redirect with `> "$R/gh-variables.txt"`) |

## 18:07 UTC opening slot (run 18:08 to 18:15)

The 18:07 cron starts the hourly canary cadence, queues the opening cohort refresh and runs the Steam canary.

| # | Command | Expected | Pass / fail | Receipt |
|---|---|---|---|---|
| 7 | `node --env-file=$SMOKE scripts/smoke-winter-sale.ts production opening > "$R/smoke-opening.json"` | Exit `0`. The explicit `steam-winter-2026` check is `200` with the Winter Sale window. `no_qualifying_observation` is a pass | Exit `1`: use the table in [smoke](./winter-sale-smoke.md#at-and-after-opening). `404 sale_event_not_found` means check the event state | `$R/smoke-opening.json` |
| 8 | `node --env-file=$SMOKE scripts/check-sale-opening.mjs calendar production > "$R/calendar-open.json"` | `state: pass`, `expected: active`, state `active` in US and GB | `*_state_upcoming_expected_active` after 18:00: the event has not flipped, check the event state | `$R/calendar-open.json` |
| 9 | `node scripts/check-sale-opening.mjs health production --since 2026-12-17T18:07:00Z > "$R/health-1807.json"` | `state: pass`, `cadence_hours: 1`, `last_run_at` after 18:07:00Z | Exit `3` (`canary_not_run_since`): the cron has not run yet, rerun every 5 minutes until 18:30. Any `failures` entry is a fail | `$R/health-1807.json` |
| 10 | `node --env-file=$SMOKE scripts/smoke-winter-sale.ts production opening-cohort > "$R/cohort-1810.json"` (from 18:10) | Exit `0` once the four checks (apps `1245620` and `620`, US and GB) report `priced` with `checkedAt` between 18:07 and 18:30 | Exit `2` before 18:07. `outside_opening_slot` early is pending: rerun before 18:30. See the result table in [smoke](./winter-sale-smoke.md#opening-price-cohort-18071830-utc) | `$R/cohort-1810.json` |

## 18:30 UTC opening confirmation (run 18:25 to 18:30)

| # | Command | Expected | Pass / fail | Receipt |
|---|---|---|---|---|
| 11 | `node --env-file=$SMOKE scripts/smoke-winter-sale.ts production opening-cohort > "$R/cohort-1830.json"` | Exit `0`, four checks `priced` | Record each check as confirmed (`priced`) or as a source failure (`steam_reported_no_price`, `steam_reported_unavailable`, or a health block with `blocked_until`). Any other result is a fail: check `steam_sale_opening_dispatch`, `steam_sale_opening_partial` and `store_blocked` in Workers Logs | `$R/cohort-1830.json` |
| 12 | `node scripts/check-sale-opening.mjs health production --since 2026-12-17T18:07:00Z > "$R/health-1830.json"` | `state: pass`, `cadence_hours: 1`, `canary.status: passing` | Any `failures` entry is a fail. If the canary fails, price publishing for Steam stops: follow [Ship gate](./stores.md) | `$R/health-1830.json` |

Later hours: the same step 12 command with `--since` set to that hour's :07 (19:07, 20:07) shows the hourly cadence holding.

## 20:02 UTC route outcomes

| # | Command | Expected | Pass / fail | Receipt |
|---|---|---|---|---|
| 13 | `node --env-file=$ANALYTICS scripts/read-winter-sale-route-outcomes.mjs opening > /home/ubuntu/t3-handoff/progress/private/game-data-api-sale-route-outcomes/opening.json` | Exit `0`, `status: reported`, four routes. Compare requests, billable units, outcome counts and `gatewayOverheadP95Ms` with `baseline.json` | Exit `1` with `status: pending` before 20:02: wait. `status: unavailable`: credential or Analytics Engine fault, rerun once, then escalate. A rise in `server_error`, `rate_limited` or `quota_exceeded` against the baseline is a finding to investigate | `.../game-data-api-sale-route-outcomes/opening.json` |

## 20:30 UTC canary cadence, HOT cohort and observed windows

| # | Command | Expected | Pass / fail | Receipt |
|---|---|---|---|---|
| 14 | `node scripts/check-sale-opening.mjs health production --since 2026-12-17T20:07:00Z > "$R/health-2030.json"` | `state: pass`, `cadence_hours: 1`, `streak_runs` at least 3 higher than in step 1 with the same `streak_started_at` | Exit `3`: rerun. A reset `streak_started_at` means a canary failed during the sale: fail, check `price_canary_failed` in Workers Logs | `$R/health-2030.json` |
| 15 | HOT cohort share (rank 14, `FLOOR-SALE-OPENING-STEAM-HOT-COHORT`) | Appended by that row when it ships | Defined by that row | `$R/hot-cohort-2030.json` |
| 16 | Observed onset windows (rank 19, `FLOOR-SALE-CANARY-OBSERVED-ONSET`) | Appended by that row when it ships | Defined by that row | `$R/observed-onset-2030.json` |

## After midnight UTC (from 00:01 on December 18)

| # | Command | Expected | Pass / fail | Receipt |
|---|---|---|---|---|
| 17 | `node --env-file=$ANALYTICS --env-file=$ADMIN scripts/read-winter-sale-visits.mjs 2026-12-17 > "$R/visits-2026-12-17.json"` | Exit `0`, `openingHours` with measured page loads, accepted tagged signups and attempts per 100 page loads | The script accepts completed UTC days only: exit `1` with a usage message earlier. `unavailable` in any field is a fail, rerun once | `$R/visits-2026-12-17.json` |

## Rollback: close the calendar (`SALE_CALENDAR=off`)

Use it if the calendar serves wrong dates or the collector ingests a bad event. Prices, lows and the canary are unaffected.

1. Remove the collector's ops cron entry so nothing posts while the switch changes.
2. `gh variable set SALE_CALENDAR --env production --body off -R TogetherWeOwn/game-data-api`.
3. Release a new main commit through the protected gate (WORKING-MODEL §2 step 8). Production flags apply on deploy only.
4. Verify with `node --env-file=$SMOKE scripts/check-sale-opening.mjs calendar production`. The expected result is `state: fail` with `us_http_503_sale_calendar_unavailable` and `gb_http_503_sale_calendar_unavailable`. Save it as `$R/calendar-rollback.json`. Health, Steam prices and the canary `sale_window` still pass.
5. Reopen: `gh variable set SALE_CALENDAR --env production --body on -R TogetherWeOwn/game-data-api` (or delete the variable), release again, and expect step 3 to pass.

If a protected rollback removes signup tracking before the window ends, clear `sale_opening_signups.tracking_started_at` for this window with the release rollback, as described in the [signup readout](./go-to-market.md#steam-winter-sale-campaign).

## Dry-run receipts (December 5, 2026, 18:33 UTC)

Run today against the deployed production (`7a766b01`) and staging (`3ef18616`) Workers. They are read-only and kept in `/home/ubuntu/t3-handoff/progress/private/game-data-api-sale-opening/dry-run-2026-12-05/`.

| Step | Command run | Exit | Result |
|---|---|---|---|
| 1 | `check-sale-opening.mjs health production` | `0` | `pass`, Steam canary `passing`, `streak_runs: 14`, `cadence_hours: 6`, window as expected |
| 1 | `check-sale-opening.mjs health staging` | `0` | `pass` |
| 9, 12, 14 | `check-sale-opening.mjs health production --since 2026-12-17T18:07:00Z` | `3` | `pending` (`canary_not_run_since`), as expected before opening |
| 2 | `smoke-winter-sale.ts production pre-opening` | `0` | `ok: true`, eight results |
| 7 | `smoke-winter-sale.ts production opening` | `2` | Refused: "Choose the mode for the current UTC time" |
| 10, 11 | `smoke-winter-sale.ts production opening-cohort` | `2` | Refused outside the opening day: "Run opening-cohort between 18:07 and 19:00 UTC on the opening day" |
| 3 | `check-sale-opening.mjs calendar production` | `0` | `pass`, `expected: upcoming`, `steam-winter-2026` in US and GB |
| 4 | `check-sale-opening.mjs signups production` | `0` | `pass`, `openingStatus: pending` |
| 4 | `check-sale-opening.mjs signups staging` | `0` | `pass`, `openingStatus: pending` |
| 5 | `read-winter-sale-route-outcomes.mjs baseline` | `0` | `reported`, four routes (all zero requests at baseline traffic) |
| 13 | `read-winter-sale-route-outcomes.mjs opening` | `1` | `pending`, no Cloudflare query |
| 17 | `read-winter-sale-visits.mjs 2026-12-04` | `0` | Report with `no_observations` page loads and `before_tracking` signups |
| 17 | `read-winter-sale-visits.mjs 2026-12-17` | `1` | Refused: distinct completed UTC days only |
| 6 | `gh variable list --env production` | `0` | No `SALE_CALENDAR` variable (default `on`) |

Not run today:

- **Staging smoke, calendar and cohort.** The smoke and calendar need a Free and a Starter key for staging, and the staging perf key is Free (it gets `403 entitlement_required` on the calendar, as designed). The opening cohort runs against production only.
- **The `SALE_CALENDAR=off` switch itself.** It needs a protected release. Its 503 outcome is covered by `test/sale-calendar.test.ts`.
- **`opening` smoke and cohort.** They refuse to run before the opening day. The local rehearsal `npx vitest run test/winter-sale-smoke.test.ts test/steam-sale-opening.test.ts` covers their results.

## Keeping this page honest

`node --test scripts/winter-sale-opening-runbook.node.mjs` fails if a script, test file or linked document named here no longer exists, if a step is missing a command, or if a time section disappears. It runs in `npm run test:ops`.
