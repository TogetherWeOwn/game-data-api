# Stripe reconciliation readout

Operators use this private report to catch payments that need manual attention. It reads the
last 24 hours of Workers Logs, ending five minutes before each poll to allow for ingestion.
Each signal shows its count and the UTC time and age of its oldest occurrence. A Workers Logs
record appears once in the saved report and once under `new_exceptions` across overlapping polls.
Separate log records remain visible. A count describes recorded exceptions, including ones support
may already have handled. Track case ownership and resolution in the existing support system.

## Run on the ops host

Use the released revision, Node 24, and the existing Workers Observability Read credential.
Keep the report and its poll log in a mode-0700 directory on the ops host. Use a separate report
and lock for staging. The report is published atomically with mode 0600. It contains only the
allowlisted codes, UTC times, counts and ages, the Worker dashboard link, and hashes of Workers
Logs record IDs used for deduplication. Use the dashboard link in the saved report to triage
exceptions. The poll log shows the Worker, UTC window, and signal summaries, plus new exceptions
for billing or incident state for signup. Keep the report and poll log private.

```sh
node --env-file=/home/ubuntu/secure-drop/t3-trace-workers-observability-read.env \
  scripts/read-billing-reconciliation.mjs game-data-api-production /private/path/production.json --dry-run
```

The dry-run shows the result without saving a report or marking exceptions seen. Schedule the
normal command hourly on the ops host with `flock`, using the same report path for each poll.
For example, after creating `/home/ubuntu/.local/state/game-data-api/billing-reconciliation` with
mode 0700, install the script from the verified release checkout.

```sh
install -m 0644 scripts/read-billing-reconciliation.mjs scripts/check-worker-alerts.mjs /home/ubuntu/.local/lib/game-data-api/
```

```cron
11 * * * * /usr/bin/flock -n /home/ubuntu/.local/state/game-data-api/billing-reconciliation/production.lock /usr/bin/node --env-file=/home/ubuntu/secure-drop/t3-trace-workers-observability-read.env /home/ubuntu/.local/lib/game-data-api/read-billing-reconciliation.mjs game-data-api-production /home/ubuntu/.local/state/game-data-api/billing-reconciliation/production.json >>/home/ubuntu/.local/state/game-data-api/billing-reconciliation/production.log 2>&1
```

Check `production.json` during the support shift. If its window stops advancing or the poll log
reports an error, check the read credential and use the Workers Logs dashboard for the missed UTC
interval. Query failures and capped responses leave the last successful report in place. For a
large result, narrow the dashboard to smaller UTC intervals. If monitoring is stopped for over
24 hours, use the dashboard to cover the gap within log retention. To roll back, remove this cron
entry and retain the private report for deduplication when monitoring resumes.

## Triage a signal

1. Follow `observability` from the report. In **Logs**, filter by the exact `code` and the UTC time
   of the row. Use the existing restricted Stripe dashboard in test mode for staging and live mode
   for production. Keep customer and Stripe object details in the restricted systems.
2. Check the original Checkout session, its invoice and any newer invoices on the subscription.
   Confirm collection, refunds or disputes, the price and plan, and ownership of the API account.
   Ask for a request reference and approximate UTC time via the existing support channel if more
   evidence is needed. Use the same support case for follow-up logs about the same payment.
3. Use the steps below and escalate an unresolved case to the billing operator on the support shift.
   Record the action and confirm the account's plan and subscription state before closing the case.

| Code                                           | Operator action                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `billing_unlinked_paid_subscription`           | Check whether access was already granted and whether the Checkout was held. For a matching, settled payment, have the billing operator reconcile the Stripe link and paid plan. If the payment cannot be linked safely, route it for refund after verifying the charge and whether it was already refunded. This applies to refused links even when there was no prior hold.                                                   |
| `billing_failed_checkout_needs_reconciliation` | Compare the Checkout invoice with newer subscription invoices. Leave a `-1` support hold in place until the billing operator confirms settlement or closes the unpaid subscription, then have the operator settle or release the hold. A `-2` reservation means cleanup was in progress. If Stripe exhausts retries and the reservation remains, check the invoice and subscription in Stripe before treating it as abandoned. |
| `billing_unmapped_price`                       | Match the price to the intended plan and validate the payment. Escalate an unknown or missing mapping to the billing operator before granting access. An invoice covered entirely by credits needs a later positive collection to grant an upgrade.                                                                                                                                                                            |
| `webhook_proof_rejected`                       | Compare the current deploy attempt and `billing.webhook` in `/v1/health` with the Stripe proof job and endpoint in that environment. A stale probe can be resolved once the current attempt verifies. If the current proof fails, escalate through the protected deployment workflow.                                                                                                                                          |

## Signup delivery

The signup page can return HTTP 200 before the link is issued and emailed. The signup
mode reads the three signup failure codes over a 30-minute UTC window ending five minutes
before the poll. The private report gives each code's count and oldest failure time and
age. A failed send and its failed withdrawal appear as separate log counts.
Billing verification emails share the same sender and failure codes, so their send and
withdrawal failures can also appear in this report.

The monitor opens one OpenMausBot incident for the Head of Engineering when it finds
two or more `signup_email_failed` or `signup_link_failed` events at least five minutes
apart within the window. A full window with neither code clears the incident. A failed
Cloudflare query preserves the last report and the incident state. If the last
successful report falls 30 minutes behind, a failed query opens a separate ops
incident. Subsequent failed polls reuse its delivery ID until a query succeeds.
A failed ops send for a signup delivery incident
stays pending and retries on the next successful poll with the same delivery ID.
Addresses, links, tokens and raw log records stay out of the report and notification.

Use the same ops host, script and credential as Stripe reconciliation. Keep a separate
report, log and lock for signup so its ten-minute schedule runs independently. Before
installing the cron entry, read production logs with `--signup --dry-run` and the target
report path. The dry-run writes no report and sends no incident. Check that the first
scheduled poll advances the report window. Exercise the incident route with synthetic
log events and an isolated report, and label the ops message as a test.
For a manual poll that writes to the scheduled report path, use the same `flock` command.

```cron
2,12,22,32,42,52 * * * * /usr/bin/flock -n /home/ubuntu/.local/state/game-data-api/billing-reconciliation/signup.lock /usr/bin/env OMB_CLI_BIN=/home/ubuntu/.local/bin/openmausbot /usr/bin/node --env-file=/home/ubuntu/secure-drop/t3-trace-workers-observability-read.env /home/ubuntu/.local/lib/game-data-api/read-billing-reconciliation.mjs game-data-api-production /home/ubuntu/.local/state/game-data-api/billing-reconciliation/signup.json --signup >>/home/ubuntu/.local/state/game-data-api/billing-reconciliation/signup.log 2>&1
```

In the private report, match the UTC window and code to the Worker’s **Observability →
Logs**. Filter on the exact code. Check **Email Service → Activity** for delivery or
rejection in the same interval and confirm the configured sender domain is verified.
A `signup_link_failed` entry points to link issuance, so check the Worker and D1.
`signup_link_withdraw_failed` means an unsent link can still occupy a signup cap slot.
Escalate repeated failures to the operator on the support shift.

Ask the caller for the approximate UTC request time and, if needed, their address in the
restricted support case. Ask them to check spam or quarantine. Once delivery is healthy,
have them request a fresh link from the browser they will use to open it. The link
expires after 30 minutes. For a per-address cap, wait up to an hour before retrying.
The usual signup and network caps can quietly suppress delivery, so confirm those limits
when the monitor is quiet. Keep the link and its token out of the support case.

To roll back signup monitoring, remove its cron entry and retain the private report
so deduplication can resume with the same state.
