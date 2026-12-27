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
  The public status snapshot uses invocation events for route uptime, and for the p95 of
  routes that need no API key. Invocation `$workers.wallTimeMs` includes work deferred with
  `waitUntil`, and every API-key request defers its 10 s lease return, so those routes
  report p95 from the metering dataset instead: the `double5` request duration (the time
  until the response is ready) of successful requests, read with `CF_ANALYTICS_TOKEN`. A
  keyed route with no metered traffic, or a deployment without that token, shows `—`.
  Rows written before `double5` existed hold 0 and are skipped, so the first complete hour
  after a release reports only requests the new build served.
  Clean first-attempt price refresh, listing, and detail jobs that leave prices
  unchanged emit their routine `queue_done` line 10% of the time. Retries, changed
  prices, skips, rejected products, and abnormal results keep their completion line.
  Use the D1-backed `/v1/prices/status` refresh-day counters for refresh and
  store-call totals. Counts from `queue_done` are sampled. Counters are written after the
  prices commit, so a failed counter write loses them: once the day is archived,
  `uncountedChanges` gives the stored price changes they missed. The D1 rows, store calls and
  products behind those changes are unknown, so treat that day's other totals as minimums.
  `null` means no gap was recorded, which includes days that were never compared. The
  `price_refresh_day_flush_failed` line lists the counters that write held. D1 does not say
  whether a failed write was applied, so check the day's totals before adding them back.
  An attempt that stops on an unexpected error before it adds its counters, with no price change,
  leaves no gap and no failure, so the counters are minimums on every day.
  Subscription observations are the exception. Their rows are counted in the batch that stores them,
  so a lost counter write does not lose them.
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

On 2026-12-04 from 20:00 to 21:15 UTC, shared staging was serving the dashboard
request-ID change. It retained 2,632 invocation events, 886 application logs,
1,731 spans, and approximately 257 traces. Its application logs included 112
routine price completion lines. The monthly estimate uses a full day to cover
hourly and daily jobs. The full window ran from 2026-12-03 21:15 UTC to 2026-12-04
21:15 UTC and spans the dashboard deploy. The server-side request-ID and sampling
settings were already in place. [Dashboard change #131](https://github.com/TogetherWeOwn/game-data-api/pull/131)

The candidate projection holds each Worker's measured traffic mix constant,
estimates spans and distinct traces from 10% to 100% head sampling, and retains
10% of the eligible routine completion logs.

| Metric                                     | Staging measured | Staging projected | Production measured | Production projected |
| ------------------------------------------ | ---------------: | ----------------: | ------------------: | -------------------: |
| Invocation log events/day                  |           63,310 |            63,310 |              12,044 |               12,044 |
| Application log events/day                 |           72,818 |            63,814 |              69,578 |               60,538 |
| Trace spans/day                            |           64,555 |           645,550 |              42,061 |              420,610 |
| Approximate distinct traces/day            |            6,128 |            61,280 |               1,277 |               12,770 |
| Estimated ingestion GB/30 days             |             9.92 |             47.56 |                5.31 |                33.51 |
| Estimated storage GB-month                 |             2.31 |             11.10 |                1.24 |                 7.82 |
| Estimated monthly charge at marginal rates |            $2.71 |            $13.00 |               $1.45 |                $9.16 |

These two Workers share one account allowance. Together they project **81.07 GB
of ingestion and 18.92 GB-month of storage** per 30 days, up from 15.23 GB and
3.55 GB-month. The two Workers alone would incur **$8.66/month** after the included
allowances, or **$22.16/month** if other workloads already consume those allowances.
At staging's traffic mix, one production Worker would be sized at 47.56 GB and
$13.00/month at marginal rates. Check Billable Usage after the first full UTC day
and remeasure as customer traffic changes.

### Production readout under #168 (partial window)

Production has run #168's sampling since the `8d130f05` deploy succeeded at 2026-12-05
08:45:04 UTC. Every later production deploy kept the same `observability` block. The
24-hour window on that setting runs **2026-12-05 09:00 UTC to 2026-12-06 09:00 UTC**.
It can be measured after **2026-12-06 09:05 UTC**, which leaves the five-minute
ingestion margin. No UTC day is complete on #168 yet, so Billable Usage has no row to
reconcile. The Observability Read token also cannot read billing (HTTP 403).

Measured now: 2026-12-05 09:00 to 21:45 UTC (12.75 h, builds `8d130f05` through
`f0349d99`), scaled linearly to 24 h. The window is not diurnally complete, so treat the
figures as provisional.

| Metric                                     | Measured 12.75 h |  Per day | Doc production projection |
| ------------------------------------------ | ---------------: | -------: | ------------------------: |
| Invocation log events                      |            5,697 |   10,724 |                    12,044 |
| Application log events                     |            9,019 |   16,977 |                    60,538 |
| Trace spans                                |          250,237 |  471,034 |                   420,610 |
| Approximate distinct traces                |            5,343 |   10,057 |                    12,770 |
| Estimated ingestion                        |         0.568 GB | 1.069 GB |                           |
| Estimated ingestion GB/30 days             |                  |    32.06 |                     33.51 |
| Estimated storage GB-month                 |                  |     7.48 |                      7.82 |
| Estimated monthly charge at marginal rates |                  |    $8.76 |                     $9.16 |

The estimate sits inside the $1.45–$13.00 range and 4% under the projection. Spans are 96%
of the bytes. Application logs are 3.6 times below the projection because the 10% sampling
of routine price completion lines is live (858 retained lines in the window, about 1,615 a
day). Over the window, queue consumers produced 3,015 of the 5,697 invocations and HTTP
produced 2,185. In the three sampled hours below, queue consumers produced 49.2k of 62.7k
spans and HTTP 10.8k, so background work, not customer traffic, sets today's volume.

### Sale projection (Dec 17-20)

The marginal cost of an HTTP request comes from three production hours (12:00, 16:00 and
20:00 UTC), which held 933 HTTP traces and 10,811 spans, or 11.6 spans per request. At
the measured 2,185 bytes per span, 2,523 bytes per invocation event and 0.24 application
logs per request, one request retains about **28.0 KB**. That is **28 GB and $7.66 per
million requests** at marginal rates (ingestion plus seven-day storage). The mix is whatever
production served in those hours, including health probes, and may under-represent keyed
routes with admission and D1 spans, which can cost more per request. Remeasure it during the first sale hour.

The load fixture plans for 1,100 requests/minute, ten times the 110 fetches in the busiest
production minute so far (2026-12-04 15:18 UTC). The 2,200/minute headroom run is twenty
times. Sustaining those rates for all 24 hours is a ceiling, not a forecast. It adds the
measured background volume of 1.07 GB/day.

| Four-day sale window                | HTTP requests | Retained GB | Charge at marginal rates |
| ----------------------------------- | ------------: | ----------: | -----------------------: |
| 110/min sustained (observed peak)   |        0.63 M |        22.0 |                    $6.02 |
| 1,100/min sustained (planning rate) |        6.34 M |       181.8 |                   $49.69 |
| 2,200/min sustained (headroom run)  |       12.67 M |       359.3 |                   $98.21 |

The ceilings are 1–2% of the $5,000/month cost story. The planning ceiling exceeds the
$13.00 range. The sampling decision waits for the complete window. A head rate below 100%
cannot keep error traces, because Cloudflare picks the sample before the status is known,
so the option set is: keep 100% and accept the ceiling, or lower the trace rate and rely on
invocation logs, which stay at 100% and carry the request ID and status. The 10% routine
price log rate stays either way.

### Isolated before and after

On 2026-12-04, the workers.dev test site replayed 24 successful HTTP requests,
24 forced 503 responses from the unconfigured Stripe webhook, and 96 synthetic
unchanged price refresh messages on both the base build (`e53fa04`) and the
candidate Worker code (`7ec742f`). Both builds passed the normal test-site smoke.
Cloudflare settings readback confirmed query-string redaction, and the synthetic
query marker was absent from returned logs and spans.

| Retained during replay           | Before | With 100% trace head sampling |
| -------------------------------- | -----: | ----------------------------: |
| Invocation log events            |     51 |                            51 |
| Application log events           |    120 |                            33 |
| Routine price completion logs    |     96 |                             9 |
| Trace spans                      |     87 |                           531 |
| Distinct trace IDs               |      7 |                            51 |
| Forced 503s with a log and trace |   2/24 |                         24/24 |

The candidate had an invocation log and trace for all 48 HTTP requests. Starting
with the customer-visible error ID `a64de322aa0398e8`, the support command found
the 503 log and trace in **20.7 seconds**, including telemetry ingestion.
After the replay, Cloudflare inventory confirmed removal of the Worker, D1,
R2, and all three queues. The workers.dev health URL returned HTTP 404.
