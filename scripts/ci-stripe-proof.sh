#!/usr/bin/env bash
# CI only, after a deploy: prove the Worker's STRIPE_WEBHOOK_SECRET is the signing secret of
# this environment's Stripe webhook endpoint. A `whsec_` carries no endpoint or mode, so a
# wrong one would let Checkout take payments whose webhooks the Worker then rejects. The
# Worker keeps Checkout closed (503) after each deploy until a Stripe event verifies under
# its secret (`billing.webhook` in /v1/health); this makes Stripe send one, with no charge: it opens a
# Starter Checkout session and expires it at once, and Stripe delivers
# `checkout.session.expired`. On every deploy it also checks the endpoint is enabled and
# subscribed to every event the Worker handles, and fails (never edits it) if not.
# Without STRIPE_SECRET_KEY it checks the deployed Worker reports billing off instead.
#
# Usage: scripts/ci-stripe-proof.sh <base-url>   (needs STRIPE_SECRET_KEY, STRIPE_PRICE_STARTER)
set -euo pipefail
set +x # never trace: requests carry the Stripe key

base="${1:?Usage: scripts/ci-stripe-proof.sh <base-url>}"
base="${base%/}"
# Match the attempt that published the Worker when resuming production verification.
deploy_id="${PROOF_DEPLOY_ID:-${GITHUB_RUN_ID:?GITHUB_RUN_ID is not set}.${GITHUB_RUN_ATTEMPT:?GITHUB_RUN_ATTEMPT is not set}}"

# Billing state of the deployment under test: "stale" while health still answers from
# another commit or deploy attempt (the Worker this deploy replaced), "unreachable" on a
# transient failure; both are retried.
billing_state() {
  curl -q -sS --max-time 15 "$base/v1/health" 2>/dev/null |
    jq -r --arg commit "${GITHUB_SHA:-}" --arg deploy "$deploy_id" '
      if ($commit != "" and .commit != $commit) or (.billing.mode != "off" and .billing.deploy != $deploy) then "stale"
      else (.billing.webhook // .billing.mode // "missing") end' 2>/dev/null ||
    echo unreachable
}

if [[ -z "${STRIPE_SECRET_KEY:-}" ]]; then
  # Billing is meant to be off: confirm the deployed Worker (this commit) says so, since it
  # could still hold Stripe secrets from an earlier deploy.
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
# Every event the Worker handles (one list, shared with scripts/stripe-endpoint-sync.sh).
mapfile -t required < "$(dirname "$0")/stripe-webhook-events.txt"

# Checked on every deploy, even one already proven: a disabled endpoint or a dropped event
# would leave Checkout taking payments that are never fulfilled. Never changed from here.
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

# The proof is per deploy attempt (see webhookProofId): a fresh deploy starts unverified.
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
  --data-urlencode "metadata[deploy]=$deploy_id")" # PROOF_SESSION_PURPOSE and DEPLOY_ID in src/billing.ts
session_id="$(jq -r .id <<<"$session")"
# What a buyer sees: the line item's product name and the presentment currency, which must be
# the Price's own (adaptive pricing off) so Checkout matches /pricing. Names only, no secrets.
# This flags a bad presentation in CI; it does not hold Checkout closed (the webhook proof
# below still runs, and a rerun finds the endpoint already verified).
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
