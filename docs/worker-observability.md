# Worker observability

## Find a customer request

Ask for the request ID and approximate UTC time. Customers can copy the ID from the
dashboard error, an API error's `referenceId`, or the `X-Request-Id` response header.
Use `game-data-api-production` for customer traffic and `game-data-api-staging` for
test keys. A Cloudflare Ray ID works with or without the data center suffix.

On the ops host, run the shared read-only lookup. Use a longer lookback if needed.

```sh
/home/ubuntu/t3-handoff/bin/t3-trace "$REQUEST_ID" --worker game-data-api-production --since 1h
```

The log line shows UTC time, HTTP status, and request reference. The trace line shows
the trace ID, duration, and span count. Open **Cloudflare → Workers & Pages → Worker →
Observability → Traces** and search that trace ID to see the waterfall. In **Logs**,
set the UTC window and filter `$metadata.rayId` to the bare Ray ID or `requestId` to
the exact value from the error. For a handled 5xx, the structured error log also
contains the application error code.

Start with a window that includes the reported UTC time. For a fresh request, retry
after a few seconds if ingestion is still catching up. Retention is seven days.
For older reports, use the [alert timeline and metrics](worker-alerts.md) for the
reported UTC interval. Share only the reference, timestamp, status, and diagnosis in
the support reply.

## Sampling and alerts

There is one production Worker, `game-data-api-production`. It includes the HTTP,
cron, queue, and Durable Object handlers. Staging uses the same sampling settings.

- Workers Traces use 100% head sampling. Cloudflare chooses the sample at invocation
  start, before status or duration is known.
- Workers Logs retain native invocation events and diagnostic application events.
  The public status snapshot uses invocation events for route uptime and latency.
  Clean first-attempt price refresh, listing, and detail jobs that leave prices
  unchanged emit their routine `queue_done` line 10% of the time. Retries, changed
  prices, skips, rejected products, and abnormal results keep their completion line.
- OBS-ALERTS reads Cloudflare GraphQL analytics for failed requests, latency, queue
  backlog and lag, and failed crons. Its inputs and thresholds are independent of
  Workers Logs and Traces. Customer request IDs, RUM, and query-string redaction
  continue to apply.

## Measure volume and cost

Run the aggregate query with Workers Observability Read credentials. This example
uses the scoped ops credentials and a complete UTC day. Set the end at least five
minutes in the past to allow ingestion. Use the same command with the production
Worker name after release.

```sh
node --env-file=/home/ubuntu/secure-drop/t3-trace-workers-observability-read.env \
  scripts/measure-worker-observability.mjs game-data-api-staging "$START_UTC" "$END_UTC"
```

The query counts retained invocation log events, application log events, and trace
spans. It also reports approximate distinct trace IDs and the subset of application
logs eligible for sampling. For each four-hour block and event class it multiplies
the count by the mean Cloudflare `eventSize` of up to 100 returned rows. The estimated
bytes are a per-Worker projection. Use **Observability → Billable Usage** for the
account's usage and charges.

For a representative 24-hour window, multiply estimated bytes by 30 and divide by
one billion for monthly ingestion GB. At seven-day retention, multiply monthly GB
by 7/30 for steady-state GB-month. Cloudflare includes 50 GB of ingestion and
10 GB-month of storage per Paid account billing cycle. Charge the excess at
$0.25/GB and $0.10/GB-month respectively. The shared allowances cover other
Workers and observability products too. [Cloudflare pricing](https://developers.cloudflare.com/observability/pricing/)

### Staging baseline and production projection

The shared staging Worker ran the request-ID instrumentation from [#131](https://github.com/TogetherWeOwn/game-data-api/pull/131)
throughout the measurement window, 2026-12-03 21:15 UTC to 2026-12-04 21:15 UTC.
Use staging traffic as the production Worker's sizing case. The candidate column
holds that traffic mix constant, projects spans and trace IDs from 10% to 100%
head sampling, and subtracts 90% of the 10,005 measured routine price logs.

| Per Worker at staging traffic | Measured baseline | Candidate projection |
| --- | ---: | ---: |
| Invocation log events/day | 63,310 | 63,310 |
| Application log events/day | 72,818 | 63,814 |
| Trace spans/day | 64,555 | 645,550 |
| Approximate distinct traces/day | 6,128 | 61,280 |
| Estimated ingestion GB/30 days | 9.92 | 47.56 |
| Estimated storage GB-month | 2.31 | 11.10 |
| Estimated monthly charge if this Worker uses the entire allowance | $0.00 | $0.11 |
| Estimated monthly charge with the shared allowance already consumed | $2.71 | $13.00 |

Review the first full UTC day after deployment against this projection. Trace
volume dominates the change. The sampled price completion lines save an estimated
0.21 GB per 30 days at this load, and the platform trace rate covers every outcome.
