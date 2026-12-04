#!/usr/bin/env bash
# Manual (workflow_dispatch) only: subscribe this environment's Stripe webhook endpoint to
# every event the Worker handles (scripts/stripe-webhook-events.txt). Idempotent: it adds
# missing events to the ones already enabled and changes nothing else (never the URL, the
# signing secret or other endpoints); with nothing missing it makes no write. Prints only
# the endpoint id and event names.
#
# Usage: scripts/stripe-endpoint-sync.sh <base-url>   (needs STRIPE_SECRET_KEY)
set -euo pipefail
set +x # never trace: requests carry the Stripe key

base="${1:?Usage: scripts/stripe-endpoint-sync.sh <base-url>}"
base="${base%/}"
: "${STRIPE_SECRET_KEY:?STRIPE_SECRET_KEY is not set in this environment}"
mapfile -t required < "$(dirname "$0")/stripe-webhook-events.txt"
hook_url="$base/v1/billing/webhook"

# The key goes to curl through a config file descriptor, never on the command line; -q
# first so no runner-wide curl config applies. Stripe error bodies carry no secrets.
stripe() { curl -q -sS --max-time 20 --fail-with-body --config <(printf 'user = "%s:"\n' "$STRIPE_SECRET_KEY") "$@"; }
api=https://api.stripe.com/v1

matches='[]'
after=''
while :; do
  page="$(stripe "$api/webhook_endpoints?limit=100${after:+&starting_after=$after}")"
  matches="$(jq -s --arg url "$hook_url" '.[0] + [.[1].data[] | select(.url == $url)]' <(echo "$matches") <(echo "$page"))"
  [[ "$(jq -r .has_more <<<"$page")" == true ]] || break
  after="$(jq -r '.data[-1].id' <<<"$page")"
done
if [[ "$(jq length <<<"$matches")" -ne 1 ]]; then
  echo "::error::Expected exactly one Stripe webhook endpoint for $hook_url in this key's mode, found $(jq length <<<"$matches"). Not creating one."
  exit 1
fi
endpoint_id="$(jq -r '.[0].id' <<<"$matches")"
[[ "$endpoint_id" =~ ^we_[A-Za-z0-9]+$ ]] || { echo "::error::Unexpected endpoint id"; exit 1; }
echo "Endpoint $endpoint_id ($(jq -r '.[0].status' <<<"$matches"))"

enabled="$(jq -r '.[0].enabled_events[]' <<<"$matches")"
if grep -qx '\*' <<<"$enabled"; then
  echo "Subscribed to all events (*); nothing to add."
  exit 0
fi
missing=()
for event in "${required[@]}"; do grep -qxF "$event" <<<"$enabled" || missing+=("$event"); done
if ((${#missing[@]} == 0)); then
  echo "Already subscribed to all ${#required[@]} handled events; nothing to change."
  exit 0
fi
echo "Adding: ${missing[*]}"

# Re-read right before the write, so the update keeps whatever is enabled now.
current="$(stripe "$api/webhook_endpoints/$endpoint_id")"
form=()
while IFS= read -r event; do
  [[ -n "$event" ]] && form+=(--data-urlencode "enabled_events[]=$event")
done < <({ jq -r '.enabled_events[]' <<<"$current"; printf '%s\n' "${required[@]}"; } | sort -u)
updated="$(stripe "$api/webhook_endpoints/$endpoint_id" "${form[@]}")"

still=()
after_events="$(jq -r '.enabled_events[]' <<<"$updated")"
for event in "${required[@]}"; do grep -qxF "$event" <<<"$after_events" || still+=("$event"); done
if ((${#still[@]})); then
  echo "::error::Still missing after the update: ${still[*]}"
  exit 1
fi
echo "Endpoint $endpoint_id now subscribed to: $(tr '\n' ' ' <<<"$after_events")"
