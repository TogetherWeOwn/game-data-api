# Winter Sale opening smoke

Use Node.js 24.2 or later. Load the target environment's existing Free and Starter smoke keys from a private environment file as `GDA_SMOKE_FREE_KEY` and `GDA_SMOKE_STARTER_KEY`.

## Before opening

After the protected production deploy and its gateway checks pass, record the deployed commit from `/v1/health`, the workflow run, and the smoke's JSON output in the release evidence. Run this before **December 17, 2026 at 18:00 UTC**.

```sh
node --env-file=/path/to/private/smoke-keys.env scripts/smoke-winter-sale.ts production pre-opening
```

Each run makes eight GETs, four per market, for Steam Elden Ring (`1245620`). Each request has a ten-second timeout. The command accepts `staging` with staging credentials and runs the same checks against the shared staging Worker.

| Check                                | Expected in US and GB                                                                           |
| ------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Free current price                   | `200` with a priced amount in USD or GBP, a check time and a Steam product link for that market |
| Free lows                            | `403 entitlement_required` with Starter guidance and the upgrade help link                      |
| Starter historical lows              | `200` with attributed all-recorded and rolling 90-day lows in the local currency                |
| Starter explicit `steam-winter-2026` | `404 sale_event_not_found` before opening                                                       |

The pre-opening `404` is the documented response for both future and unknown event IDs. The opening run confirms that the event can be read once it starts.

## At and after opening

```sh
node --env-file=/path/to/private/smoke-keys.env scripts/smoke-winter-sale.ts production opening
```

The first three checks have the same expectations. The explicit event should return `200` with the Winter Sale window. `no_qualifying_observation` means the event is readable and the API returned `saleEvent.low: null` for the expected currency. Rerun after Steam price collection confirms a discount to record `observed_sale_low` with its minor-unit amount and observation time.

For escalation, keep the market, check, UTC run time, HTTP status, API error code and request ID from the JSON report.

| Result                                                          | Where to investigate                                                  |
| --------------------------------------------------------------- | --------------------------------------------------------------------- |
| `404 sale_event_not_found` at opening                           | Check the event ID, Steamworks start time and deployed event state    |
| `404 not_tracked`, an unusable price or missing historical lows | Check the Steam product and market coverage and freshness             |
| `401` or an unexpected `403 entitlement_required`               | Check the smoke credential's environment, account status and plan     |
| `request_failed`                                                | Check Worker reachability. A transport failure may have no request ID |

Exit `0` means all checks met the selected mode's expectations. Exit `1` means at least one check failed. Exit `2` means invocation, key or mode validation failed before any GETs.

## Opening price cohort (18:07–18:30 UTC)

The 18:07 UTC cron queues one extra Steam refresh per market (US, GB) for the two published example apps, `1245620` and `620`, through the normal refresh path. The scheduler skips this refresh only if the Steam canary gate is closed or neither app is in the tracked list. It logs `steam_sale_opening_dispatch` with the result, including whether Steam was in block back-off. A cron delivered twice queues it once. The consumer logs every opening job as `queue_done` or `queue_failed` with a `steamSaleOpening` field. If Steam is in back-off when the job runs, or blocks its read, the job retries just after the back-off ends, as long as that retry starts by 18:27 UTC so it can finish by 18:30. Normally this is a single retry, but a block that clears and comes back can bring a second one, up to the queue's three retries. Each further block lengthens the back-off (15 minutes, then 1 hour, then 6 hours). If other Steam reads at 18:07 are blocked too, the back-off usually runs past 18:27 and the job is acknowledged without a retry. In that case the Steam entry in `/v1/health` (`state: "blocked"` and `blocked_until`) and the `store_blocked` log, which carries the signal, are the only record of the source failure.

From 18:10 UTC, and again before 18:30 UTC, run the command below. The script refuses to run outside 18:07–19:00 UTC on the opening day:

```sh
node --env-file=/path/to/private/smoke-keys.env scripts/smoke-winter-sale.ts production opening-cohort
```

Only `GDA_SMOKE_FREE_KEY` is required, and the mode runs against production only, because staging never queues the opening read. The report has four checks (two apps × US/GB). A check passes with `priced` only when the current price was checked between 18:07 and 18:30 UTC through the direct Steam store API, in the market's currency. Each result includes `checkedAt`, `source` (the Steam store URL) and the request ID.

| Result                                                                           | Meaning                                                                                                               |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `outside_opening_slot`                                                           | The last check predates 18:07 UTC. Look for the `steam_sale_opening_dispatch` and `queue_*` logs                      |
| `steam_reported_no_price` / `steam_reported_unavailable`                         | Steam answered for that app and market without a price. This is a recorded source result                              |
| `outside_opening_slot` for one app while the other app in the same market passed | Look for `steam_sale_opening_partial` in the logs. It lists the app Steam's response rejected and the reason          |
| `stale_current_price`, `unexpected_price_source`                                 | Check the Steam entry in `/v1/health` for a block and its `blocked_until`, and the `store_blocked` log for the signal |

At 18:30 UTC, record each check as confirmed (`priced`) or as a source failure, using the health block state, the `store_blocked` signal or the Steam response outcome.

## Local opening rehearsal

```sh
npx vitest run test/winter-sale-smoke.test.ts test/steam-sale-opening.test.ts
```

The Workers test uses local D1 and R2, real Free and Starter route admission, and synthetic observations in both currencies. It exercises one millisecond before opening, the exact opening when the older discount expires without qualifying, and a discount seeded one millisecond after opening. It also checks how the run reports an absent event at opening.
