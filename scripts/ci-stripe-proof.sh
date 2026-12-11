#!/usr/bin/env bash
set -euo pipefail
set +x

base="${1:?Usage: scripts/ci-stripe-proof.sh <base-url>}"
base="${base%/}"
deploy_id="${PROOF_DEPLOY_ID:-${GITHUB_RUN_ID:?GITHUB_RUN_ID is not set}.${GITHUB_RUN_ATTEMPT:?GITHUB_RUN_ATTEMPT is not set}}"

billing_state() {
  curl -q -sS --max-time 15 "$base/v1/health" 2>/dev/null |
    jq -r --arg commit "${GITHUB_SHA:-}" --arg deploy "$deploy_id" '
      if ($commit != "" and .commit != $commit) or (.billing.mode != "off" and .billing.deploy != $deploy) then "stale"
      else (.billing.webhook // .billing.mode // "missing") end' 2>/dev/null ||
    echo unreachable
}

if [[ -z "${STRIPE_SECRET_KEY:-}" ]]; then
  for _ in $(seq 1 12); do
    state="$(billing_state)"
    [[ "$state" == off ]] && { echo "Stripe is off in this environment, and the deployed Worker reports billing off."; exit 0; }
    [[ "$state" == stale || "$state" == unreachable ]] || break
    sleep 5
  done
  echo "::error::STRIPE_SECRET_KEY is not set here, but the deployed Worker reports billing \"$state\"."
  exit 1
fi
: "${STRIPE_PRICE_STARTER:?STRIPE_PRICE_STARTER is required with STRIPE_SECRET_KEY}"

# The key goes to curl through a config file descriptor, never on the command line; -q
# first so no runner-wide curl config (e.g. tracing) applies.
stripe() { curl -q -sS --max-time 20 --fail-with-body --config <(printf 'user = "%s:"\n' "$STRIPE_SECRET_KEY") "$@"; }
api=https://api.stripe.com/v1
hook_url="$base/v1/billing/webhook"
mapfile -t required < "$(dirname "$0")/stripe-webhook-events.txt"

matches='[]'
after=''
while :; do
  page="$(stripe "$api/webhook_endpoints?limit=100${after:+&starting_after=$after}")"
  matches="$(jq -s --arg url "$hook_url" '.[0] + [.[1].data[] | select(.url == $url)]' <(echo "$matches") <(echo "$page"))"
  [[ "$(jq -r .has_more <<<"$page")" == true ]] || break
  after="$(jq -r '.data[-1].id' <<<"$page")"
done
if [[ "$(jq length <<<"$matches")" -ne 1 ]]; then
  echo "::error::Expected exactly one Stripe webhook endpoint for $hook_url in this key's mode, found $(jq length <<<"$matches")"
  exit 1
fi
endpoint_id="$(jq -r '.[0].id' <<<"$matches")"
if [[ "$(jq -r '.[0].status' <<<"$matches")" != enabled ]]; then
  echo "::error::Stripe webhook endpoint $endpoint_id is disabled"
  exit 1
fi
enabled="$(jq -r '.[0].enabled_events[]' <<<"$matches")"
if ! grep -qx '\*' <<<"$enabled"; then
  missing=()
  for event in "${required[@]}"; do grep -qxF "$event" <<<"$enabled" || missing+=("$event"); done
  if ((${#missing[@]})); then
    echo "::error::Stripe webhook endpoint $endpoint_id is not subscribed to: ${missing[*]}. Run the \"Stripe webhook endpoint sync\" workflow for this environment, then re-run this job."
    exit 1
  fi
fi

deadline=$((SECONDS + 60))
while :; do
  state="$(billing_state)"
  [[ ("$state" == unreachable || "$state" == stale) && $SECONDS -lt $deadline ]] || break
  sleep 5
done
if [[ "$state" == verified ]]; then
  echo "Endpoint $endpoint_id checked; this deployment's webhook secret is already verified."
  exit 0
fi
if [[ "$state" != unverified ]]; then
  echo "::error::/v1/health reports billing '$state'; expected a Stripe mode with an unverified or verified webhook"
  exit 1
fi

session="$(stripe "$api/checkout/sessions" \
  --data-urlencode mode=subscription \
  --data-urlencode "line_items[0][price]=$STRIPE_PRICE_STARTER" \
  --data-urlencode "line_items[0][quantity]=1" \
  --data-urlencode "adaptive_pricing[enabled]=false" \
  --data-urlencode "custom_text[submit][message]=Game Data API Starter plan: 250,000 requests a month, billed monthly in the price shown." \
  --data-urlencode "success_url=$base/pricing" \
  --data-urlencode "cancel_url=$base/pricing" \
  --data-urlencode "metadata[purpose]=deploy_webhook_proof" \
  --data-urlencode "metadata[deploy]=$deploy_id")"
session_id="$(jq -r .id <<<"$session")"
stripe -X POST "$api/checkout/sessions/$session_id/expire" > /dev/null
echo "Opened and expired Checkout session $session_id (never payable)."
shown="$(stripe -G "$api/checkout/sessions/$session_id" --data-urlencode "expand[]=line_items")"
echo "Checkout line item: \"$(jq -r '.line_items.data[0].description // "?"' <<<"$shown")\" in $(jq -r '.currency // "?"' <<<"$shown") ($(jq -r '.line_items.data[0].price.currency // "?"' <<<"$shown") price); adaptive pricing enabled: $(jq -r '.adaptive_pricing.enabled | tostring' <<<"$shown"); plan text: $(jq -r '.custom_text.submit.message // "none"' <<<"$shown" | cut -c1-60)"
if [[ "$(jq -r '.currency' <<<"$shown")" != "$(jq -r '.line_items.data[0].price.currency' <<<"$shown")" ]] || [[ "$(jq -r '.adaptive_pricing.enabled | tostring' <<<"$shown")" != false ]] \
  || ! jq -e '.custom_text.submit.message | test("Starter plan: 250,000 requests")' <<<"$shown" > /dev/null; then
  echo "::error::Checkout session $session_id does not show the Starter plan text, has adaptive pricing on, or bills in a currency other than the Price's"
  exit 1
fi
echo "Waiting for Stripe's webhook."

# Five minutes: if the Worker couldn't confirm the probe yet it answers 503 and Stripe
# redelivers the event.
deadline=$((SECONDS + 300))
while ((SECONDS < deadline)); do
  sleep 5
  state="$(billing_state)"
  if [[ "$state" == verified ]]; then
    echo "Stripe webhook verified: the Worker's secret signs endpoint $endpoint_id's events. Checkout is open."
    exit 0
  fi
done
echo "::error::No Stripe event verified within 5 minutes. STRIPE_WEBHOOK_SECRET is probably not endpoint $endpoint_id's signing secret (or the endpoint is failing); Checkout stays closed (503). If the Worker secret changes, deploy a new main commit through protected CI."
exit 1
