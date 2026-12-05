# Worker and refresh queue alerts

Stripe exceptions are covered by the [private billing reconciliation readout](billing-reconciliation.md).

The ops monitor reads the existing Cloudflare GraphQL Analytics datasets every five minutes and sends
new incidents to the Head of Engineering through OpenMausBot. It uses the project’s read-only
analytics credentials and one GraphQL request per poll per environment. STORE-HEALTH owns the
separate 24-hour price freshness alert.

| Signal | Trigger | Window |
| --- | --- | --- |
| Worker error rate | At least 5 failed HTTP invocations and at least 2% of HTTP invocations. Counts HTTP 5xx responses and Worker runtime failures once each. Client disconnects alone do not count as failures. | 15 minutes |
| Worker p95 latency | At least 1,000 ms of Worker request duration with at least 30 HTTP invocations. | 15 minutes |
| Refresh queue backlog | Each of three consecutive five-minute averages is at least 3,500 queued messages. | 15 minutes |
| Refresh queue lag | Mean time from enqueue to delivery of at least 35 minutes. This includes deliberately delayed messages, including the 30-minute Global sampling delay. Backlog covers stalls with no deliveries. | 15 minutes |
| Failed cron | Any failed scheduled invocation, grouped by the invocation minute. | 3-hour search to catch late analytics |
| Monitor failure | Three consecutive failed reads of Cloudflare analytics. | Three polls |

The windows end five minutes behind the poll boundary to allow for Cloudflare ingestion. The trigger
uses Cloudflare’s adaptive estimates. Latency uses request duration, which excludes background
`waitUntil()` work. Counts and durations below the thresholds silently rearm the alert. A known
five-minute average below 3,500 rearms the backlog alert. Missing samples alone leave incident
state intact. Cron failures alert once per minute of occurrence. State and
pending deliveries are saved locally, and delivery retries use the same OpenMausBot message ID.
Each alert includes the measured value, the applicable threshold, the UTC window or event time,
and a link to the affected environment’s Worker metrics, queue metrics, or Worker Observability.

## Rollout and response

Run the monitor from the ops host using the released Git revision. The staging rehearsal uses the
staging token and its own state file. Install the production cron entry after the protected release,
with absolute paths to Node 24.2 or newer, the released checkout, and the OpenMausBot CLI. Create
`/home/ubuntu/gda-collector/worker-alerts` with mode 0700 before adding the entry.

```cron
*/5 * * * * /usr/bin/flock -n /home/ubuntu/gda-collector/worker-alerts/production.lock /usr/bin/timeout 120 /usr/bin/env OMB_CLI_BIN=/home/ubuntu/.local/bin/openmausbot /path/to/node --env-file=/home/ubuntu/secure-drop/cf-game-data-api-production-analytics-ro.env /path/to/released/game-data-api/scripts/check-worker-alerts.mjs production /home/ubuntu/gda-collector/worker-alerts/production.json >>/home/ubuntu/gda-collector/worker-alerts/production.log 2>&1
```

Append `--dry-run` to the script arguments to read metrics and preview alerts without sending or
writing state. Use it before enabling the cron. An empty state will deliver any failed cron events
already present in the three-hour lookback. Use `staging`, a staging-specific state path, and the staging analytics credential
file for a rehearsal. Keep credential file contents out of logs. Roll back by removing the
monitor’s cron entry. Keep the saved state if you plan to restart monitoring.

For error and latency alerts, open the affected Worker’s Metrics and Observability views and
filter to the UTC window in the alert. For backlog and lag, check the refresh queue’s consumer
health, retries and throughput. For a cron failure, check the scheduled invocation in Workers
Logs. For a monitor failure, check its ops log and whether the read-only token still has Analytics
Read access. If the state is unreadable or OpenMausBot is down, the monitor exits nonzero and records
the failure in `production.log`. Check this log during rollout and when investigating missing pages.
Preserve an unreadable state file before rebuilding it, since it can contain pending deliveries.

Cloudflare documents the [Workers metrics](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/),
[Queues metrics](https://developers.cloudflare.com/queues/observability/metrics/) and
[GraphQL limits](https://developers.cloudflare.com/analytics/graphql-api/limits/).
