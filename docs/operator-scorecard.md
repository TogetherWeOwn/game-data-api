# Weekly operator scorecard

Read `GET /v1/admin/scorecard` with the environment's operator bearer token. Use production for the weekly readout. Test-mode reads contain only test revenue. The endpoint returns aggregates and uses `Cache-Control: no-store`.

```sh
curl --silent --show-error --fail --header @operator-auth-header.txt \
  https://game-data-api-production.5150.workers.dev/v1/admin/scorecard | jq
```

Keep the header file private and use the same `Authorization: Bearer …` header as the signup funnel.

## Conversion and revenue

- `funnel.data` reuses the 90-day UTC signup cohorts from `/v1/admin/funnel`. `funnel.week` sums the seven completed UTC signup days. Rates use link attempts as the denominator for key issuance and issued accounts for activation and paid conversion. A rate with no eligible denominator is null. Later milestones accrue to the original signup day, so recent cohorts can still gain activation and paid conversion.
- `funnel.saleSignupCohort` (also `saleSignupCohort` in `/v1/admin/funnel`) includes the daily subset tagged by the Steam Winter Sale guide. Each row gives the UTC link creation day, its age in days, accepted new-account link attempts, accounts issued a key, accounts that reached recorded Checkout, first successful data calls, and first paid conversions. `checkoutReached` counts each issued account with a recorded Checkout session once, including expired and unpaid sessions. Checkout and payment accrue to the original signup cohort. Reaching recorded Checkout measures session creation. The signup, issuance, activation, and paid counts are included in the corresponding overall totals. Rates use the same denominators as the weekly funnel and appear once their denominator is positive.
- `revenue` reports gross list MRR in USD cents for Starter, Pro and Business. It reads Stripe's subscriptions for the configured prices and retired prices recorded on completed Game Data API Checkout sessions. Free and Internal accounts contribute no MRR. A multi-item subscription contributes the amount of each matching recurring item to that item's plan.
- MRR uses the billed quantity times the fixed USD Stripe Price, normalized to a month using 12 months, 52 weeks or 365 days per year as applicable. Cent rounding happens per plan. Discounts, taxes added to the price, credits, refunds, fees and invoice prorations do not change gross list MRR. The result can differ from Stripe Billing analytics or collected revenue.
- Active and past-due subscriptions count, including subscriptions scheduled to cancel that are still active or past due. Churn takes effect when the subscription leaves those statuses. Trialing, unpaid, canceled, incomplete, paused and collection-paused subscriptions contribute zero. A fully read empty Stripe result is available with zero MRR. Missing configuration, an unsupported price or incomplete Stripe data makes MRR unavailable.
- `target` tracks the remaining gross MRR to the $5,000/month goal. Its remaining amount is unavailable when Stripe MRR is unavailable.

## Publish the latest attributable cost window

The readout uses the current aggregate at `operator/scorecard-cost-v1.json` in the environment's private DATA bucket. Publish a newer closed window as the Cost and Performance review produces one. Use the same UTC window and project/environment scope for both components. Use USD cents from itemized bills or project-scoped provider usage estimates, and include only the attributable share of shared expenses. Record the calculation and source privately with the cost review. Keep account-wide charges without attribution and earlier run-rate scenarios out of the input.

For the combined Optloop, use the seven completed UTC days ending at midnight on the report day. Reconcile Cloudflare usage against [Billable Usage](https://developers.cloudflare.com/billing/manage/billable-usage/) for the same charge days. The [v1 billing API](https://developers.cloudflare.com/api/resources/billing/subresources/usage/methods/get_account_usage_v1/) requires requests spanning a billing cycle anchor. Fetch both cycles if the week crosses the anchor, then keep the daily rows whose charge periods fall within the scorecard window.

- Use the daily USD billed charge directly when the provider identifies a production resource. For a shared charge, compare the account analytics total to billed consumption in the same units. If they reconcile, allocate the daily billed charge by the production resource's share of that consumption. For example, use the production D1 database's write rows and the account's write rows for D1 write charges. Sum the allocated costs before rounding to cents.
- Keep a private ledger of the dates, resource scopes, account and production quantities, allocation, and excluded lines. An absent billing line can reflect a reporting delay. For Workers AI, require project attribution for paid usage. Account-wide neurons without a production identifier leave that component unknown when the paid share cannot be determined.
- Use `billing_attribution` for amounts derived from billed charges and `provider_usage_estimate` for amounts calculated at provider rates. If infrastructure attribution is incomplete, set `infrastructure` to null and optionally publish the reconciled amount as `infrastructureSubtotal` with the same cents and basis fields. Record which charges the subtotal covers in the private ledger. The subtotal leaves coverage unavailable even when AI cost is known.

The input contains the environment mode, inclusive start, exclusive end and the two attributable cost components. Use `null` for a component you cannot attribute. Reserve zero for a confirmed zero. This example uses illustrative amounts.

```json
{
  "mode": "live",
  "start": "2026-11-27T00:00:00.000Z",
  "end": "2026-12-04T00:00:00.000Z",
  "infrastructure": { "usdCents": 2450, "basis": "billing_attribution" },
  "ai": { "usdCents": 500, "basis": "provider_usage_estimate" }
}
```

With the project's scoped R2 credentials, compare the snapshot dates against the current readout and save the current object privately for rollback. Record its absence if this is the first publication. Run these commands from the Game Data API checkout and point `cost_dir` at the private directory that holds the input. For staging use `mode: "test"`, `--env staging` and `game-data-api-staging-data`.

```sh
umask 077
cost_dir=/path/to/private/cost-review
cost_object=game-data-api-production-data/operator/scorecard-cost-v1.json
npx wrangler r2 object get "$cost_object" --env production --remote --file "$cost_dir/prior-cost.json"
```

After saving the previous object or confirming its absence, publish the input.

```sh
npx wrangler r2 object put "$cost_object" --env production --remote \
  --content-type application/json --file "$cost_dir/scorecard-cost.json"
```

Read the authenticated scorecard again and compare the dates, cents, bases, and coverage status with the input. Verify the same window and cost status in the combined report. If verification fails and the object existed, restore it with this command.

```sh
npx wrangler r2 object put "$cost_object" --env production --remote \
  --content-type application/json --file "$cost_dir/prior-cost.json"
```

If verification fails on the first publication, remove the newly written key.

```sh
npx wrangler r2 object delete "$cost_object" --env production --remote
```

`cost` shows the published amounts with their window and basis. An infrastructure subtotal appears separately and gives the window `partial` status. `costCoverage` converts complete window spend to a 30-day run rate and shows the gap between gross MRR and that rate when both are available. MRR is a current subscription snapshot and a cost window can include unusual one-time work.

### Reconcile production cost from Billable Usage

`scripts/reconcile-production-cost.mjs` applies these rules to whole UTC charge days. It reads Cloudflare v1 Billable Usage for each billing cycle that overlaps the window. It also reads the account's GraphQL analytics in the billed units, for production and for the whole account. Each billed line is handled in this order:

- A $0 billed charge is a confirmed zero. On a paid line, the account analytics must first measure the billed quantity within 0.5%. An empty or disagreeing read is a gap, even when production shows no usage.
- A billed charge on a service without a production resource (for example KV or Containers) is also zero.
- A measured paid line is then split by production's share of that day; zero production usage gives zero.
- Anything else is a gap. The window then publishes `infrastructureSubtotal`, or a null `ai`, instead of a total.

Workers AI uses the `Regular Twitch Neurons` row and neurons tagged `game-data-api:live:*`.

A day counts only after its core rows exist: D1, Queues, R2 storage, Workers requests and CPU, and Durable Object requests. Workers requests can land a day after the others. Every run recomputes the whole window, so late rows are picked up the next day.

```sh
# Frozen inputs of the Dec 3-4 launch window: 516 cents infrastructure, 0 cents AI.
node scripts/reconcile-production-cost.mjs --input test/fixtures/production-cost-2026-12-03.json

# Live, publishing the window from --start up to the latest landed day (never past --until).
node --env-file=cost-reconcile.env --env-file=admin-production.env scripts/reconcile-production-cost.mjs \
  --start 2026-12-05 --until 2026-12-12 --out "$cost_dir" --publish
```

The cost environment file holds `CF_ACCOUNT_ID`, `CF_COST_TOKEN` and `CF_TOKEN_ID` for a token with these permissions:

- account-level Billing Read, Account Analytics Read, Queues Metadata Read and Workers Scripts Read;
- Bucket Item Read and Write on the production DATA bucket only.

The command writes the object through R2's S3 API with that token. The admin file supplies `GDA_URL` and `GDA_ADMIN_TOKEN` for the readback. Each run writes `input-*.json`, `ledger-*.json` and `scorecard-cost.json` to `--out`. Pass an `input-*.json` back with `--input` to reproduce that run. Publishing skips an unchanged object. Before it writes, it saves the current object as `prior-cost.json`. It then reads the authenticated scorecard back and restores the prior object if the window does not match.

### Capture and reconcile Workers AI by feature

Catalog mapping and Steam news classification tag their existing Workers AI calls with `game-data-api:live:catalog-mapping` and `game-data-api:live:steam-news` in production. Test-key Workers use `test` in place of `live`. Each returned or failed call produces a `workers_ai_call` record with the feature tag, model, outcome, and Clef's returned input tokens when available. A model response counts as a successful call even if the feature discards it. Disabled classification and other work that skips the binding produce no call records.

Capture each completed UTC day while Workers Logs still retains it. Check the production Worker's deployment history and record an uninterrupted interval in which all serving versions had the instrumentation. End the interval when an uninstrumented version begins serving or when versions cannot be verified. Start a new interval when full instrumentation resumes. A day's paid attribution requires a verified interval spanning that whole UTC day. Set `CF_ACCOUNT_ID`, `CF_ANALYTICS_TOKEN` (Account Analytics Read), and `CF_OBSERVABILITY_TOKEN` (Workers Observability Read) in the shell.

```sh
umask 077
node scripts/read-workers-ai-cost.mjs capture "$utc_day" "$cost_dir/ai-day.json" "$covered_from_utc" "$covered_through_utc"
node scripts/read-workers-ai-cost.mjs reconcile "$cost_dir/ai-day.json" "$cost_dir/billing-cycle.json" > "$cost_dir/ai-receipt.json"
```

Use UTC timestamps ending in `Z`. Omit both timestamps when continuous deployment coverage is unknown. The capture writes a new private file, and a repeated capture requires a new path. Use the original successful v1 Billable Usage responses for the billing cycles that cover the day. The second command accepts up to two cycle files. Run it without a billing file for a provisional readout, then rerun it with the rated receipt as it becomes available. For the weekly cost input, provide a JSON array with the seven saved daily captures in place of `ai-day.json`.

The report compares scoped call counts and available input tokens against Workers AI Analytics, and shows provider neurons for each feature. `estimatedNeurons` converts observed input tokens at the [published model rate](https://developers.cloudflare.com/workers-ai/platform/pricing/). Use `callsWithInputTokens` to see how much of the local usage that estimate covers. `grossRatedUsd` values observed provider neurons at the public rate before the account's free allocation. The billed amount comes from the daily account-wide neuron row. The script compares consumed neurons to the account analytics total to within half a neuron for whole-unit billing, then allocates that day's USD charge in proportion to each feature's provider neurons. The receipt includes measured amounts and differences for investigation. Missing ledger days, unsupported billing scope or units, partial measurement windows, and reconciliation mismatches leave affected attributable amounts unavailable.

Copy the report's `ai` field into the existing scorecard input when its start and end match the infrastructure window. The script rounds only the summed attributable USD to cents for this field. Keep the report, captures, and provider receipts private with the cost review. Keep `ai` null while the window has a gap and leave cost coverage unavailable whenever either component is incomplete.

## Add the scorecard to the Cost / Performance / CX Optloop

`scripts/optloop-scorecard.mjs` takes the saved shared Optloop report as its Markdown base. Its weekly section covers the seven completed UTC signup days as of the report timestamp. The shared Optloop's rolling measurements retain their original scope.

The Winter Sale section reports tagged daily cohorts and a closed-week total. Each rate shows its eligible denominator, and each daily row gives the number of UTC date boundaries since signup. The December 17 daily cohort combines tagged signups before and after the 18:00 UTC opening. The campaign visit readout pairs a separate opening-hours signup count with measured page loads for the same six hours. Late activations and first paid conversions update their original signup day while it is in the report window. These milestones count accounts once. Gross list MRR is a separate capture-time snapshot of current subscriptions across all sources. The report dates the latest published cost window and calculates cost coverage only when complete cost attribution covers the report week. [Campaign readout](./go-to-market.md#steam-winter-sale-campaign)

Run the layout preview with the current Optloop base from the handoff directory. This example supplies only the scorecard, so tagged conversion appears as unavailable. The focused `node --test scripts/optloop-scorecard.node.mjs` fixtures exercise the matching pair of tagged aggregates.

```sh
node scripts/optloop-scorecard.mjs \
  --report /home/ubuntu/t3-handoff/progress/optloop/REPORT.md \
  --source fixture \
  --scorecard test/fixtures/optloop-scorecard.json \
  --measurements test/fixtures/optloop-operations.json \
  --at 2026-12-05T07:00:00Z
```

### Scheduled private production report

On the ops host, install the reviewed renderer and its locked Node dependencies in a dedicated release directory. Run it at 07:50 UTC on Mondays, after the shared 07:30 UTC Optloop job. Keep the output and log in a mode-0700 directory. Load `GDA_ADMIN_TOKEN` from the existing private production operator environment file. The renderer reads and reconciles the production aggregates, then publishes the Markdown atomically with mode 0600. It attempts the two reads up to three times with bounded backoff. If the reads or reconciliation still fail, the last published report stays in place. The scheduled job can use `--measurements` when a separate closed-week operations aggregate is available.

This example uses the ops host's UTC scheduler timezone and the installed release at `/home/ubuntu/.local/lib/game-data-api/optloop/current`. Check `timedatectl show -p Timezone --value` before installing it and confirm the shared Optloop is scheduled at 07:30 UTC on the same host.

```cron
50 7 * * 1 /usr/bin/flock -n /home/ubuntu/.local/state/game-data-api/optloop/production.lock /usr/bin/node --env-file=/home/ubuntu/t3-handoff/secrets/game-data-api/admin-production.env /home/ubuntu/.local/lib/game-data-api/optloop/current/scripts/optloop-scorecard.mjs --report /home/ubuntu/t3-handoff/progress/optloop/REPORT.md --source operator --fetch-production --output /home/ubuntu/.local/state/game-data-api/optloop/REPORT.md >>/home/ubuntu/.local/state/game-data-api/optloop/cron.log 2>&1
```

Run the same command with a separate private `--output` path to verify production readback. Confirm the capture time, independent funnel reconciliation, tagged status, MRR target and latest cost window in the private report. Two valid, reconciled empty tagged lists confirm zero tagged signups in the closed week. A manual render shows a gap for missing tagged aggregates. The first scheduled report after opening falls on December 21. Check that the capture date and the shared Optloop report date match that run, and that the December 17 partial-day note appears. To roll back, remove this cron entry or point the release symlink back to the previous verified renderer.

### Manual production readback

Use the existing operator credential to capture the scorecard and funnel together on the report day. The report reconciles weekly sitewide counts and daily tagged counts against the independent funnel. A late activation or payment between captures can change a closed signup day's counts. Capture the pair again if the report flags a mismatch.

Keep the inputs and combined output in a private directory. Use the existing header file and save successful responses without printing them.

```sh
umask 077
gda_url=https://game-data-api-production.5150.workers.dev
curl -fsS --header @operator-auth-header.txt "$gda_url/v1/admin/scorecard" -o scorecard.json &&
curl -fsS --header @operator-auth-header.txt "$gda_url/v1/admin/funnel" -o funnel.json &&
node scripts/optloop-scorecard.mjs \
  --report /home/ubuntu/t3-handoff/progress/optloop/REPORT.md \
  --source operator --scorecard scorecard.json --funnel funnel.json \
  --measurements operations.json > gda-weekly-optloop.md
```

Run the script from the Game Data API checkout with private file paths as needed. Choose `--source fixture` for JSON inputs marked with a top-level `"fixture": true`. `--source operator` rejects that marker and requires a live scorecard capture from the first UTC day after the seven-day window, less than 24 hours old at the report timestamp. `--at` defaults to the current UTC time. Use it to reproduce a report with its original report timestamp. An unavailable source or a mismatched measurement window displays a gap. The cost coverage calculation requires both cost components from the same closed-week window. A first production proof requires a report with the independent funnel reconciliation and a current-build operations comparison.

### Prepare the operations aggregate

Use the shape in [the operations fixture](../test/fixtures/optloop-operations.json). Each block contains only production aggregates scoped to its exact, end-exclusive UTC timestamps. The `week` block matches the scorecard's seven completed UTC days. The optional `currentBuild` block names the full deployed commit and spans at most 24 hours, ending within 24 hours of report generation. Use a period in which that commit served the whole window.

| Field  | Source and mapping                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cron` | Count unique hourly scheduled timestamps from retained `cron_summary` logs for `observedSlots`. At each `:07` the report expects one slot. Use the Workers Analytics cron request count for `invocations` and the window's whole-invocation p95 in milliseconds for `wallP95Ms`. The [daily timing script](cost-performance.md#hourly-cron-job-timings) already provides these sources for a completed day. For a weekly p95, query that whole week. |
| `d1`   | Total D1 Analytics rows read and rows written for the production database.                                                                                                                                                                                                                                                                                                                                                                           |
| `r2`   | Total R2 Analytics requests by verb for the production DATA bucket.                                                                                                                                                                                                                                                                                                                                                                                  |
| `logs` | Workers Observability retained invocation and application log counts and estimated UTF-8 payload bytes by class, using the same scope per class. These figures measure retained payloads.                                                                                                                                                                                                                                                            |

Use `null` or omit a group when its aggregate is unavailable. Use `null` for an unavailable field within an observed group, including p95 when the invocation count is zero. Use zero only for a confirmed zero. Keep provider receipts privately with the corresponding window. The report inserts only allowlisted aggregate fields and leaves account data, provider IDs and raw logs in their source systems.
