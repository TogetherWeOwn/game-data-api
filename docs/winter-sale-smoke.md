# Winter Sale opening smoke

Use Node.js 24.2 or later. Load the target environment's existing Free and Starter smoke keys from a private environment file as `GDA_SMOKE_FREE_KEY` and `GDA_SMOKE_STARTER_KEY`.

## Before opening

After the protected production deploy and its gateway checks pass, record the deployed commit from `/v1/health`, the workflow run, and the smoke's JSON output in the release evidence. Run this before **December 17, 2026 at 18:00 UTC**.

```sh
node --env-file=/path/to/private/smoke-keys.env scripts/smoke-winter-sale.ts production pre-opening
```

Each run makes eight GETs, four per market, for Steam Elden Ring (`1245620`). Each request has a ten-second timeout. The command accepts `staging` with staging credentials and runs the same checks against the shared staging Worker.

| Check | Expected in US and GB |
|---|---|
| Free current price | `200` with a priced amount in USD or GBP, a check time and a Steam product link for that market |
| Free lows | `403 entitlement_required` with Starter guidance and the upgrade help link |
| Starter historical lows | `200` with attributed all-recorded and rolling 90-day lows in the local currency |
| Starter explicit `steam-winter-2026` | `404 sale_event_not_found` before opening |

The pre-opening `404` is the documented response for both future and unknown event IDs. The opening run confirms that the event can be read once it starts.

## At and after opening

```sh
node --env-file=/path/to/private/smoke-keys.env scripts/smoke-winter-sale.ts production opening
```

The first three checks have the same expectations. The explicit event should return `200` with the Winter Sale window. `no_qualifying_observation` means the event is readable and the API returned `saleEvent.low: null` for the expected currency. Rerun after Steam price collection confirms a discount to record `observed_sale_low` with its minor-unit amount and observation time.

For escalation, keep the market, check, UTC run time, HTTP status, API error code and request ID from the JSON report.

| Result | Where to investigate |
|---|---|
| `404 sale_event_not_found` at opening | Check the event ID, Steamworks start time and deployed event state |
| `404 not_tracked`, an unusable price or missing historical lows | Check the Steam product and market coverage and freshness |
| `401` or an unexpected `403 entitlement_required` | Check the smoke credential's environment, account status and plan |
| `request_failed` | Check Worker reachability. A transport failure may have no request ID |

Exit `0` means all checks met the selected mode's expectations. Exit `1` means at least one check failed. Exit `2` means invocation, key or mode validation failed before any GETs.

## Opening price cohort (18:07–18:30 UTC)

The 18:07 UTC cron queues one extra Steam refresh per market (US, GB) for the two published example apps, `1245620` and `620`, through the normal refresh path. The scheduler skips this refresh while Steam is in block back-off, its canary gate is closed, or neither app is in the tracked list. It logs `steam_sale_opening_dispatch` with the result. A cron delivered twice queues it once. The consumer logs every opening job as `queue_done` or `queue_failed` with a `steamSaleOpening` field. If Steam blocks the read, the block is recorded as usual and the job retries once when the back-off ends, as long as the retry can finish by 18:27 UTC. Otherwise the recorded block is the source failure.

From 18:10 UTC, and again before 18:30 UTC, run:

```sh
node --env-file=/path/to/private/smoke-keys.env scripts/smoke-winter-sale.ts production opening-cohort
```

Only `GDA_SMOKE_FREE_KEY` is required. The report has four checks (two apps × US/GB). A check passes with `priced` only when the current price was checked between 18:07 and 18:30 UTC through the direct Steam store API, in the market's currency. Each result includes `checkedAt`, `source` (the Steam store URL) and the request ID.

| Result | Meaning |
|---|---|
| `outside_opening_slot` | The last check predates 18:07 UTC. Look for the `steam_sale_opening_dispatch` and `queue_*` logs |
| `steam_reported_no_price` / `steam_reported_unavailable` | Steam answered for that app and market without a price. This is a recorded source result |
| `stale_current_price`, `unexpected_price_source` | Check Steam store health (`/v1/health`) for a block signal and back-off |

At 18:30 UTC, record each check as confirmed (`priced`) or as a source failure, using the health block signal or the Steam response outcome.

## Local opening rehearsal

```sh
npx vitest run test/winter-sale-smoke.test.ts test/steam-sale-opening.test.ts
```

The Workers test uses local D1 and R2, real Free and Starter route admission, and synthetic observations in both currencies. It exercises one millisecond before opening, the exact opening when the older discount expires without qualifying, and a discount seeded one millisecond after opening. It also checks how the run reports an absent event at opening.
