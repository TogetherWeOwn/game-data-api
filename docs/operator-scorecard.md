# Weekly operator scorecard

Read `GET /v1/admin/scorecard` with the environment's operator bearer token. Use production for the weekly readout. Test-mode reads contain only test revenue. The endpoint returns aggregates and uses `Cache-Control: no-store`.

```sh
curl --silent --show-error --fail --header @operator-auth-header.txt \
  https://game-data-api-production.5150.workers.dev/v1/admin/scorecard | jq
```

Keep the header file private and use the same `Authorization: Bearer …` header as the signup funnel.

## Conversion and revenue

- `funnel.data` reuses the 90-day UTC signup cohorts from `/v1/admin/funnel`. `funnel.week` sums the seven completed UTC signup days. Rates use link attempts as the denominator for key issuance and issued accounts for activation and paid conversion. A rate with no eligible denominator is null. Later milestones accrue to the original signup day, so recent cohorts can still gain activation and paid conversion.
- `revenue` reports gross list MRR in USD cents for Starter, Pro and Business. It reads Stripe's subscriptions for the configured prices and retired prices recorded on completed Game Data API Checkout sessions. Free and Internal accounts contribute no MRR. A multi-item subscription contributes the amount of each matching recurring item to that item's plan.
- MRR uses the billed quantity times the fixed USD Stripe Price, normalized to a month using 12 months, 52 weeks or 365 days per year as applicable. Cent rounding happens per plan. Discounts, taxes added to the price, credits, refunds, fees and invoice prorations do not change gross list MRR. The result can differ from Stripe Billing analytics or collected revenue.
- Active and past-due subscriptions count, including subscriptions scheduled to cancel that are still active or past due. Churn takes effect when the subscription leaves those statuses. Trialing, unpaid, canceled, incomplete, paused and collection-paused subscriptions contribute zero. A fully read empty Stripe result is available with zero MRR. Missing configuration, an unsupported price or incomplete Stripe data makes MRR unavailable.
- `target` tracks the remaining gross MRR to the $5,000/month goal. Its remaining amount is unavailable when Stripe MRR is unavailable.

## Publish the latest attributable cost window

The readout uses the current aggregate at `operator/scorecard-cost-v1.json` in the environment's private DATA bucket. Publish a newer closed window as the Cost and Performance review produces one. Use the same UTC window and project/environment scope for both components. Use USD cents from itemized bills or project-scoped provider usage estimates, and include only the attributable share of shared expenses. Record the calculation and source privately with the cost review. Keep account-wide charges without attribution and earlier run-rate scenarios out of the input.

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

With the project's scoped R2 credentials, compare the snapshot dates against the current readout, then publish to the corresponding bucket. For staging use `mode: "test"`, `--env staging` and `game-data-api-staging-data`. Read the scorecard again to verify the dates and amounts.

```sh
npx wrangler r2 object put game-data-api-production-data/operator/scorecard-cost-v1.json \
  --env production --remote --content-type application/json --file scorecard-cost.json
```

`cost` shows the published amounts with their window and basis. Missing data is unavailable, including for coverage when either component is missing. `costCoverage` converts complete window spend to a 30-day run rate and shows the gap between gross MRR and that rate when both are available. This is a comparable planning estimate. MRR is a current subscription snapshot and a cost window can include unusual one-time work.
