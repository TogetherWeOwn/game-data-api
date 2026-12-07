# Winter Sale keyed route outcomes

| Report     | Start UTC, inclusive                 | End UTC, exclusive             |
| ---------- | ------------------------------------ | ------------------------------ |
| `baseline` | Thursday, December 3, 2026 at 18:00  | Thursday, December 3 at 20:00  |
| `opening`  | Thursday, December 17, 2026 at 18:00 | Thursday, December 17 at 20:00 |

The baseline matches the first two sale hours by weekday, UTC time and duration. Run
`opening` from 20:02 UTC on December 17 to allow time for metering ingestion. An earlier
run reports `pending` without querying Cloudflare. Run both reports within Analytics
Engine's three-month retention window.

Use the existing production Cloudflare account Analytics Read credential from secure-drop.
Each completed run sends one aggregate SQL query to `game_data_api_production_metering`.
The recorded baseline is `baseline.json` in the operator's private launch evidence directory
at `/home/ubuntu/t3-handoff/progress/private/game-data-api-sale-route-outcomes/`.
Keep the opening receipt in the same directory.

```sh
node --env-file=/home/ubuntu/secure-drop/cf-game-data-api-production-analytics-ro.env \
  scripts/read-winter-sale-route-outcomes.mjs baseline

node --env-file=/home/ubuntu/secure-drop/cf-game-data-api-production-analytics-ro.env \
  scripts/read-winter-sale-route-outcomes.mjs opening
```

The production population includes all metered GET requests that passed key authentication,
including entitlement and admission denials, across all accounts, stores, regions and query
variants. An initial authentication failure produces no metering point, including a 429 `too_many_auth_attempts` from the per-IP key-lookup gate. Those denials appear in Workers Logs as `auth_gate_denied` (see [Worker and queue alerts](worker-alerts.md)). Route patterns are
the literal values stored by the gateway.

| Route pattern                       | Traffic included                                                                             |
| ----------------------------------- | -------------------------------------------------------------------------------------------- |
| `/v1/prices/:store/:productId`      | Single-product current prices                                                                |
| `/v1/prices/:store/:productId/lows` | Store product historical lows, including Starter entitlement denials and all event selectors |
| `/v1/deals`                         | Deals                                                                                        |
| `/v1/prices/:store`                 | Store `ids` batches and paginated listings, which share one pattern in metering              |

Compare request counts, admitted billable units, outcome counts and `gatewayOverheadP95Ms`
for the same route. Analytics Engine weights counts and the route p95 by `_sample_interval`.
Billable units reflect quota admission and can include a handler failure. The timing covers
authentication, entitlement and admission up to the point recorded by the gateway. Handler
execution, response download and client network time fall outside this measurement.

`rate_limited` and `quota_exceeded` show keyed throttling and exhausted quotas respectively.
`server_error` covers metered HTTP 5xx outcomes, including limiter-unavailable 503s during
admission and handler failures. The enum has no upstream cause attribution.
`other` preserves counts if the gateway introduces new outcome labels. A successful query
with no observed events for a route reports zero counts and a null p95. A failed or invalid
Analytics Engine response reports `unavailable`, with null routes and a nonzero exit status.
The receipt contains aggregates by route pattern and uses no account, key, request or location
dimension. [Metering layout](../src/metering.ts) · [Gateway timing](../src/routes.ts) · [Analytics Engine sampling](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/#sampling)
