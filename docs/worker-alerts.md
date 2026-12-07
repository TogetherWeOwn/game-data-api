# Worker and queue alerts

Stripe exceptions are covered by the [private billing reconciliation readout](billing-reconciliation.md).

The ops monitor reads the existing Cloudflare GraphQL Analytics datasets every five minutes and sends
new incidents to the Head of Engineering through OpenMausBot. It uses the project’s read-only
analytics credentials and one GraphQL request per poll per environment. STORE-HEALTH owns the
separate 24-hour price freshness alert.

| Signal                                     | Trigger                                                                                                                                                                                                                             | Window                                |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Worker error rate                          | At least 5 failed HTTP invocations and at least 2% of HTTP invocations. Counts HTTP 5xx responses and Worker runtime failures once each. Client disconnects alone do not count as failures.                                         | 15 minutes                            |
| Worker p95 latency                         | At least 1,000 ms of Worker request duration with at least 30 HTTP invocations.                                                                                                                                                     | 15 minutes                            |
| Key-lookup gate denials                    | At least 20 denials and at least 1% of HTTP invocations. Denials are the sum of `denials` on the Worker's `auth_gate_denied` log lines; the denominator is every HTTP invocation, so the share understates the keyed-request share. | 15 minutes                            |
| Refresh queue backlog                      | Each of three consecutive five-minute averages is at least 3,500 queued messages.                                                                                                                                                   | 15 minutes                            |
| Refresh queue lag                          | Mean time from enqueue to delivery of at least 35 minutes. This includes deliberately delayed messages, including the 30-minute Global sampling delay. Backlog covers stalls with no deliveries.                                    | 15 minutes                            |
| Price-drop webhook stall                   | Mean read lag of at least 10 minutes, or no recorded reads with at least one queued message on average in each of three consecutive five-minute samples.                                                                            | 15 minutes                            |
| Price-drop webhook queue retries exhausted | Any message written to the dedicated dead-letter queue. One alert per burst, with three quiet five-minute buckets between alerts.                                                                                                   | 3-hour search to catch late analytics |
| Failed cron                                | Any failed scheduled invocation, grouped by the invocation minute.                                                                                                                                                                  | 3-hour search to catch late analytics |
| Production D1 rows written                 | Rows written reach 12× the 7-day median daily total scaled to the window, or 3× that median for the UTC day so far, and never less than 500,000 (15 minutes), 1,000,000 (60 minutes) or 5,000,000 (day).                            | 15 and 60 minutes, and the UTC day    |
| Production D1 rows read                    | The same rule for rows read, with floors of 15,000,000 (15 minutes), 30,000,000 (60 minutes) and 300,000,000 (day).                                                                                                                 | 15 and 60 minutes, and the UTC day    |
| Monitor failure                            | Three consecutive failed reads of Cloudflare analytics, including the sale queue and production D1 datasets.                                                                                                                        | Three polls                           |

The windows end five minutes behind the poll boundary to allow for Cloudflare ingestion. The trigger
uses Cloudflare’s adaptive estimates. Latency uses request duration, which excludes background
`waitUntil()` work. Counts and durations below the thresholds silently rearm the alert. A known
five-minute average below 3,500 rearms the backlog alert. Missing samples alone leave incident
state intact. Cron failures alert once per minute of occurrence. State and
pending deliveries are saved locally, and delivery retries use the same OpenMausBot message ID.
Each alert includes the measured value, the applicable threshold, the UTC window or event time,
and a link to the affected environment’s Worker metrics, queue metrics, or Worker Observability.

The monitor reads `game-data-api-<environment>-alerts` and `game-data-api-<environment>-altdlq`
in the existing request. The delivery consumer allows one attempt and three retries, with delays
of 30, 60 and 90 seconds plus time to process each attempt. The 10-minute lag threshold leaves
room for that retry sequence. A measured lag below 10 minutes rearms the stall alert. With no
lag measurement, a backlog sample below one queued message rearms it. Sparse backlog and no
lag leave its state intact. The dead-letter consumer drains messages, so the monitor counts
writes and remembers each bucket with writes across overlapping polls and restarts.
If the monitor is down for longer than the three-hour lookback, check dead-letter write history
in the affected queue’s Metrics view for the gap. A sale-queue analytics error counts toward the
monitor failure threshold while available Worker and refresh-queue data continue to drive alerts.

The production baseline from November 28 at 07:00 UTC through December 5 at 07:00 UTC had no
reported delivery reads, backlog samples, or dead-letter writes. The retry schedule sets the
initial thresholds while the production baseline is quiet.

## Key-lookup gate denials

The per-IP gate on lookups of unrecognised key ids (`AUTH_LIMITER`, 50 per 10 s) answers 429
`too_many_auth_attempts`. Each isolate writes at most one `auth_gate_denied` line per 10 seconds, so a
flood cannot raise the volume of this line (each denied request still gets its normal invocation log). The first denial logs at once and the line's `denials` field carries the
count since the isolate's previous line. Its other fields are `route` (pattern, never the path or
query), `colo`, `ip_bucket` (IPv4 /24 or IPv6 /48), `build` and `interval_ms`. It holds no key, key id,
account id or full address. Denials after an isolate's last line go uncounted, so the total is a floor.

This alert reads Workers Logs, which the Analytics Read token cannot, so the monitor also needs a
Workers Observability Read token as `CF_OBSERVABILITY_TOKEN`. The existing credential
at `/home/ubuntu/secure-drop/t3-trace-workers-observability-read.env` names it `CLOUDFLARE_API_TOKEN`,
so add a monitor-only env file that sets `CF_OBSERVABILITY_TOKEN` to its value and pass it as a second
`--env-file`. With the token set, three consecutive failed Workers Logs reads raise a "gate denial monitor failing" alert. Without it the monitor logs
`Key-lookup gate alert is off` each poll, skips this signal and keeps the
others. To size the gate, sum `denials` over a sale window in Workers Logs for the total. A line names
only the `route` and `ip_bucket` of the denial that triggered it, while its count covers every denial
the isolate saw in that window. Per-bucket and per-route sums are therefore approximate, and a flood
spread across many addresses is credited to few buckets. Count distinct `ip_bucket` values for spread.

## Production D1 rows

The production poll adds two aliases to the same GraphQL request: `d1AnalyticsAdaptiveGroups` by
five minutes for the last hour and by UTC date for the last seven days plus today. Staging is not
monitored because shared staging pauses bulk collection. The 7-day baseline is the median daily
total of the complete prior UTC days returned, and needs at least three of them. With fewer, only
the fixed floors apply, so a new database or a gap in analytics does not invent a baseline. An
empty or malformed D1 result counts as a failed poll and leaves D1 alert state untouched, since the
production database writes every hour.

Each metric tracks its 15-minute, 60-minute and day checks separately. A check opens when it reaches
its limit and closes once it falls under a quarter of it. A newly opened check pages unless that metric
paged within the last hour, so one burst that grows from the 15-minute window into the 60-minute total
pages once, and so does a burst that crosses midnight UTC. Inside that hour a check that opens at four
times its limit still pages, so a runaway after a small alert is not hidden. The day total crossing its
limit does not page a metric that already paged that UTC day. A later burst, or a reopened window after
the hour, pages again. Rows written and rows read page separately, so a backfill that raises both sends
two messages in the same poll. The alert lists every window over its limit with its rows, the busiest
five minutes of the last hour, the median it was compared with, and a link to the database metrics. A
poll runs 5 to 10 minutes after the end of the window it reads, so a burst is paged 10 to 15 minutes
after its five-minute bucket starts, plus any Cloudflare ingestion delay.

The floors come from production D1 analytics for December 3 at 18:15 UTC through December 5 at
23:55 UTC, kept as `test/fixtures/d1-production-5min.json`. Cloudflare retains these five-minute
buckets from December 3 at 18:15 UTC only. Since the December 5 release the busiest 15 minutes wrote
131,438 rows and the busiest hour 685,379, and the day wrote 1,786,224. Rows read were at most
4.8 million in 15 minutes, 10.0 million in an hour and 96.3 million in a day. On December 4 the 21:25
bucket alone wrote 2,239,540 rows and the day wrote 12,487,285. The floors sit above the first
group and below the second. The replay tests run the monitor over both days: December 5 stays
quiet, and December 4, which ran at the 60-minute floor all day, pages at 03:55, 11:40, 15:00 and 21:30 (the burst). Raise a floor
only after the baseline shows normal load above it. Lowering the multiples makes the alert noisier
during planned backfills.

## Rollout and response

Run the monitor from the ops host using the released Git revision. The staging rehearsal uses the
staging token and its own state file. Install the production cron entry after the protected release,
with absolute paths to Node 24.2 or newer, the released checkout, and the OpenMausBot CLI. Create
`/home/ubuntu/gda-collector/worker-alerts` with mode 0700 before adding the entry.

```cron
*/5 * * * * /usr/bin/flock -n /home/ubuntu/gda-collector/worker-alerts/production.lock /usr/bin/timeout 120 /usr/bin/env OMB_CLI_BIN=/home/ubuntu/.local/bin/openmausbot /path/to/node --env-file=/home/ubuntu/secure-drop/cf-game-data-api-production-analytics-ro.env /path/to/released/game-data-api/scripts/check-worker-alerts.mjs production /home/ubuntu/gda-collector/worker-alerts/production.json >>/home/ubuntu/gda-collector/worker-alerts/production.log 2>&1
```

Append `--dry-run` to the script arguments to read metrics and preview alerts without sending or
writing state. Verify both webhook queue IDs in its output before installing the updated script.
Keep the existing state and cron entry during updates. The update adds `d1Alerts` to the state. To roll
back to a script that predates it, restore the script; the older script ignores the field. The first successful scheduled poll logs
`worker_alert_poll` with both queue IDs and the UTC window end. An empty state will alert on any
failed cron events or dead-letter writes already present in the three-hour lookback. Use `staging`,
a staging-specific state path, and the staging analytics credential file for a rehearsal. Keep
credential file contents out of logs. Roll back an update by restoring the previous released script
at the cron path under `production.lock`. Save the current state before reverting to a version
that predates `saleDeadLetterAt`. When reinstalling the update, copy that field from the saved
state into the current state under the same lock so recent dead-letter alerts stay deduplicated.
To disable the monitor, remove its cron entry and keep the saved state.

For a D1 rows alert, open the database metrics from the alert link and filter to its UTC window. Compare
the busiest five minutes with the hourly cron minute (07), queue consumers and Global sampling, and
check `GET /v1/prices/status` and `GET /v1/ranks/status` for their reported rows written per day.
A planned migration, backfill or restore pages once per metric. Acknowledge it in the release thread.

For error and latency alerts, open the affected Worker’s Metrics and Observability views and
filter to the UTC window in the alert. For backlog and lag, check the refresh queue’s consumer
health, retries and throughput. For a webhook stall, check the dedicated delivery consumer’s
reads and backlog. For exhausted retries, check the dead-letter writes in the alert window and
the corresponding `price_alert_queue_retry` events in Workers Logs. The queue also carries outbox
drain jobs, which can exhaust retries during a database outage. For delivery jobs, check the
delivery records for `last_error` and `last_http_status` in the same window. For a cron failure,
check the scheduled invocation in Workers Logs. For a monitor failure, check its ops log and
whether the read-only token still has Analytics Read access. If the state is unreadable or
OpenMausBot is down, the monitor exits nonzero and records the failure in `production.log`.
Check this log during rollout and when investigating missing pages.
Preserve an unreadable state file before rebuilding it, since it can contain pending deliveries.

Cloudflare documents the [Workers metrics](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/),
[Queues metrics](https://developers.cloudflare.com/queues/observability/metrics/) and
[GraphQL limits](https://developers.cloudflare.com/analytics/graphql-api/limits/).
