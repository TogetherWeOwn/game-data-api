#!/usr/bin/env bash
set -euo pipefail
set +x

base="${1:?Usage: scripts/ci-stripe-proof.sh <base-url>}"
base="${base%/}"
deploy_id="${PROOF_DEPLOY_ID:-${GITHUB_RUN_ID:?GITHUB_RUN_ID is not set}.${GITHUB_RUN_ATTEMPT:?GITHUB_RUN_ATTEMPT is not set}}"
# Rollback targets a specific Worker version, which may predate the deploy field in off responses.
legacy_off_rollback=false
[[ -n "${PROOF_DEPLOY_ID:-}" && -n "${GITHUB_SHA:-}" ]] && legacy_off_rollback=true

# Prints this deploy's webhook state from /v1/health: verified, unverified or off. A health answer
# for another commit or deploy is stale; an error answer, or one without billing, is unknown; no
# answer is unreachable. $1: the most seconds the request may take (15 by default)
billing_state() {
  local answer status
  answer="$(curl -q -sS --max-time "${1:-15}" -w '\n%{http_code}' "$base/v1/health" 2>/dev/null)" || {
    echo unreachable
    return
  }
  status="${answer##*$'\n'}"
  jq -rs --arg status "$status" --arg commit "${GITHUB_SHA:-}" --arg deploy "$deploy_id" --argjson legacy_off_rollback "$legacy_off_rollback" '
    .[0] as $h
    | if $status != "200" or ($h.billing.mode | type) != "string" then "unknown (HTTP \($status)\(($h.error.code? // null) as $code | if $code then " \($code)" elif $status == "200" then " without billing" else "" end))"
      elif ($commit != "" and $h.commit != $commit) then "stale"
      elif $h.billing.deploy != $deploy and
        ($legacy_off_rollback and $h.billing.mode == "off" and ($h.billing | has("deploy") | not) | not) then "stale"
      else $h.billing.webhook // $h.billing.mode end' <<<"${answer%$'\n'*}" 2>/dev/null ||
    echo "unknown (HTTP $status)"
}

if [[ -z "${STRIPE_SECRET_KEY:-}" ]]; then
  for _ in $(seq 1 12); do
    state="$(billing_state)"
    [[ "$state" == off ]] && { echo "Stripe is off in this environment, and the deployed Worker reports billing off."; exit 0; }
    [[ "$state" == stale || "$state" == unreachable || "$state" == unknown* ]] || break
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

now() { date +%s; }

deadline=$(($(now) + 60))
while :; do
  state="$(billing_state)"
  [[ ("$state" == unreachable || "$state" == stale || "$state" == unknown*) && $(now) -lt $deadline ]] || break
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

# Opens a never-payable Checkout session for this deploy and expires it, so Stripe sends a
# signed checkout.session.expired that only this deploy's Worker records as proof. A session
# Stripe does not confirm stops the proof: another attempt could leave two open.
open_proof() {
  local session session_id expired shown reason
  if ! session="$(stripe "$api/checkout/sessions" \
    --data-urlencode mode=subscription \
    --data-urlencode "line_items[0][price]=$STRIPE_PRICE_STARTER" \
    --data-urlencode "line_items[0][quantity]=1" \
    --data-urlencode "adaptive_pricing[enabled]=false" \
    --data-urlencode "custom_text[submit][message]=Game Data API Starter plan: 250,000 requests a month, billed monthly in the price shown." \
    --data-urlencode "success_url=$base/pricing" \
    --data-urlencode "cancel_url=$base/pricing" \
    --data-urlencode "metadata[purpose]=deploy_webhook_proof" \
    --data-urlencode "metadata[deploy]=$deploy_id")" ||
    ! session_id="$(jq -er '.id | select(startswith("cs_"))' <<<"$session" 2>/dev/null)"; then
    reason="$(jq -r '.error.message // empty' <<<"${session:-}" 2>/dev/null || :)"
    echo "::error::Stripe did not confirm a proof Checkout session (attempt $1): ${reason:-no answer}. Stopped without another attempt; check the Dashboard for an open session with metadata deploy $deploy_id."
    exit 1
  fi
  if ! expired="$(stripe -X POST "$api/checkout/sessions/$session_id/expire")" ||
    [[ "$(jq -r .status <<<"$expired" 2>/dev/null)" != expired ]]; then
    echo "::error::Stripe did not confirm Checkout session $session_id expired. Expire it in the Dashboard if it is still open."
    exit 1
  fi
  echo "Opened and expired Checkout session $session_id (attempt $1, never payable)."
  shown="$(stripe -G "$api/checkout/sessions/$session_id" --data-urlencode "expand[]=line_items")"
  echo "Checkout line item: \"$(jq -r '.line_items.data[0].description // "?"' <<<"$shown")\" in $(jq -r '.currency // "?"' <<<"$shown") ($(jq -r '.line_items.data[0].price.currency // "?"' <<<"$shown") price); adaptive pricing enabled: $(jq -r '.adaptive_pricing.enabled | tostring' <<<"$shown"); plan text: $(jq -r '.custom_text.submit.message // "none"' <<<"$shown" | cut -c1-60)"
  if [[ "$(jq -r '.currency' <<<"$shown")" != "$(jq -r '.line_items.data[0].price.currency' <<<"$shown")" ]] || [[ "$(jq -r '.adaptive_pricing.enabled | tostring' <<<"$shown")" != false ]] \
    || ! jq -e '.custom_text.submit.message | test("Starter plan: 250,000 requests")' <<<"$shown" > /dev/null; then
    echo "::error::Checkout session $session_id does not show the Starter plan text, has adaptive pricing on, or bills in a currency other than the Price's"
    exit 1
  fi
}

# Five minutes in all, counted from before the first session. A Worker of another deploy can
# receive the event and answer 200 without recording it, and Stripe does not resend an answered
# event, so while health still reports this deploy unverified a fresh session opens after 30, 60
# and 120 more seconds, none in the last minute: at most four. Sleeps and health requests end by
# the deadline, and only a health answer received before it counts.
# During a rollout the previous version can still answer health, so a stale answer is rechecked.
# The proof stops at a stale answer 30 seconds or more after the first one. Only a matching answer
# clears that time: an error or no answer does not.
deadline=$(($(now) + 300))
attempt=1
wait=30
open_proof "$attempt"
next=$(($(now) + wait))
last="$state"
stale_since=''
echo "Waiting for Stripe's webhook."
while :; do
  left=$((deadline - $(now)))
  ((left > 1)) || break
  sleep $((left > 6 ? 5 : left - 1))
  left=$((deadline - $(now)))
  ((left > 0)) || break
  state="$(billing_state $((left < 15 ? left : 15)))"
  (($(now) < deadline)) || break
  last="$state"
  case "$state" in
    verified)
      echo "Stripe webhook verified after $attempt proof Checkout session$( ((attempt > 1)) && echo s): /v1/health reports deploy $deploy_id's webhook verified, so the Worker's secret signs endpoint $endpoint_id's events."
      exit 0
      ;;
    stale)
      if [[ -z "$stale_since" ]]; then
        stale_since="$(now)"
        echo "/v1/health answered for another commit or deploy; rechecking for 30 seconds."
      elif (($(now) - stale_since >= 30)); then
        echo "::error::$base no longer serves commit ${GITHUB_SHA:-?} with deploy $deploy_id: health still answered for another one $(($(now) - stale_since)) seconds after it first did, so this proof stopped."
        exit 1
      fi
      ;;
    unverified)
      stale_since=''
      if (($(now) >= next && $(now) + 60 <= deadline)); then
        attempt=$((attempt + 1))
        wait=$((wait * 2))
        echo "No event has verified deploy $deploy_id yet; opening a fresh proof session."
        open_proof "$attempt"
        next=$(($(now) + wait))
      fi
      ;;
    # neither credits the proof nor opens a session: only a fresh unverified answer does
    unreachable | unknown*) ;;
    *)
      echo "::error::/v1/health reports billing '$state' while waiting for the webhook; expected unverified or verified"
      exit 1
      ;;
  esac
done
echo "::error::No Stripe event verified deploy $deploy_id within 5 minutes after $attempt proof Checkout session$( ((attempt > 1)) && echo s); the last /v1/health answer before the deadline reported billing '$last'. Endpoint $endpoint_id's event deliveries in Stripe show each event's response, and webhook_proof_rejected in the Worker logs marks a proof event a Worker did not record. If the Worker secret changes, deploy a new main commit through protected CI."
exit 1
