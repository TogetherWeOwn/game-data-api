#!/usr/bin/env bash
# End-to-end proof against a deployed environment, from real requests:
# create account -> issue key -> call /v1 -> rate limit 429 -> quota 429 -> concurrent burst
# -> usage readback (limiter + Analytics Engine) -> gateway overhead p95 -> revoke.
#
# Usage: GDA_URL=https://... GDA_ADMIN_TOKEN=... scripts/staging-proof.sh
# Key secrets are never printed: the transcript shows key prefixes and last 4 characters only.
set -euo pipefail
set +x # never trace: commands below handle credentials

: "${GDA_URL:?Set GDA_URL}"
: "${GDA_ADMIN_TOKEN:?Set GDA_ADMIN_TOKEN}"
BURST="${GDA_PROOF_BURST:-120}"
BURST_QUOTA="${GDA_PROOF_BURST_QUOTA:-30}"
LOAD="${GDA_PROOF_LOAD:-600}"
data_path="/v1/prices/steam?region=us&limit=1"

umask 077
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT

# Credentials reach curl through header files, never through its arguments.
auth_file() { printf 'Authorization: Bearer %s\n' "$1" > "$work/auth.$2"; echo "$work/auth.$2"; }
admin_auth="$(auth_file "$GDA_ADMIN_TOKEN" admin)"

say() { printf '\n## %s\n' "$*"; }
redact() { sed -E 's/(gda_(test|live)_[a-z2-7]{16})_[0-9A-Za-z]{34}([0-9A-Za-z]{4})/\1_…\3/g'; }

# req METHOD PATH KEY|-|admin [BODY] -> prints "STATUS" and stores headers/body in $work/last.*
req() {
  local method="$1" path="$2" auth="$3" body="${4:-}"
  local args=(--silent --show-error --max-time 15 -X "$method" -D "$work/last.headers" -o "$work/last.body" -w '%{http_code}')
  if [[ "$auth" == admin ]]; then args+=(-H "@$admin_auth")
  elif [[ "$auth" != - ]]; then args+=(-H "@$(auth_file "$auth" req)"); fi
  if [[ -n "$body" ]]; then args+=(-H 'Content-Type: application/json' --data "$body"); fi
  curl "${args[@]}" -- "$GDA_URL$path"
}
show() {
  local status="$1"; shift
  printf '$ %s -> HTTP %s\n' "$*" "$status"
  grep -iE '^(retry-after|ratelimit-|x-quota-|server-timing|www-authenticate|x-request-id):' "$work/last.headers" | tr -d '\r' | sed 's/^/  /' || true
  jq -c . "$work/last.body" 2>/dev/null | redact | sed 's/^/  /' || true
}
expect() { if [[ "$1" != "$2" ]]; then echo "FAIL: expected HTTP $2, got $1" >&2; exit 1; fi; }
create_account() {
  local status
  status="$(req POST /v1/admin/accounts admin "$1")"
  expect "$status" 201
  cp "$work/last.body" "$work/account.json"
  show "$status" "POST /v1/admin/accounts $1"
}

echo "# Game Data API proof — $(date -u +%Y-%m-%dT%H:%M:%SZ) — $GDA_URL"

say "Health"
s="$(req GET /v1/health -)"; show "$s" "GET /v1/health"; expect "$s" 200

say "Create account (free plan, quota override 5/month) and its first key"
create_account '{"name":"proof-quota","plan":"free","monthlyQuota":5}'
acct="$(jq -r .account.id "$work/account.json")"; key="$(jq -r .key.secret "$work/account.json")"; key_id="$(jq -r .key.id "$work/account.json")"

say "Missing, malformed and wrong keys are rejected"
s="$(req GET /v1/account -)"; show "$s" "GET /v1/account (no key)"; expect "$s" 401
s="$(req GET /v1/account "${key%?}x")"; show "$s" "GET /v1/account (one character changed)"; expect "$s" 401

say "Call /v1 with the key until the monthly quota is spent"
for i in 1 2 3 4 5; do s="$(req GET "$data_path" "$key")"; show "$s" "GET $data_path #$i"; expect "$s" 200; done
s="$(req GET "$data_path" "$key")"; show "$s" "GET $data_path #6"; expect "$s" 429
jq -e '.error.code == "quota_exceeded"' "$work/last.body" > /dev/null

say "Usage readout (exact limiter count; does not spend quota)"
s="$(req GET /v1/usage "$key")"; show "$s" "GET /v1/usage"; expect "$s" 200
jq -e '.quota.used == 5 and .quota.remaining == 0' "$work/last.body" > /dev/null

say "Per-key rate limit: 3 requests/minute"
create_account '{"name":"proof-rate","plan":"free","requestsPerMinute":3}'
rate_key="$(jq -r .key.secret "$work/account.json")"
for i in 1 2 3; do s="$(req GET "$data_path" "$rate_key")"; expect "$s" 200; done
s="$(req GET "$data_path" "$rate_key")"; show "$s" "GET $data_path #4 within the minute"; expect "$s" 429
jq -e '.error.code == "rate_limited"' "$work/last.body" > /dev/null

say "Concurrent burst: $BURST parallel requests against a quota of $BURST_QUOTA"
create_account "{\"name\":\"proof-burst\",\"plan\":\"pro\",\"monthlyQuota\":$BURST_QUOTA}"
burst_key="$(jq -r .key.secret "$work/account.json")"
burst_auth="$(auth_file "$burst_key" burst)"
seq "$BURST" | xargs -P "$BURST" -I{} curl --silent --max-time 20 -o /dev/null -w '%{http_code}\n' \
  -H "@$burst_auth" -- "$GDA_URL$data_path" > "$work/burst.txt"
ok="$(grep -c '^200$' "$work/burst.txt" || true)"; limited="$(grep -c '^429$' "$work/burst.txt" || true)"
echo "200: $ok   429: $limited   other: $(( BURST - ok - limited ))"
s="$(req GET /v1/usage "$burst_key")"; show "$s" "GET /v1/usage (burst account)"
if (( ok > BURST_QUOTA )); then echo "FAIL: served $ok > quota $BURST_QUOTA" >&2; exit 1; fi
jq -e --argjson q "$BURST_QUOTA" '.quota.used <= $q' "$work/last.body" > /dev/null

say "Gateway overhead under load: $LOAD requests, 8 at a time, on one key"
load_started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
create_account '{"name":"proof-load","plan":"business"}'
load_key="$(jq -r .key.secret "$work/account.json")"; load_acct="$(jq -r .account.id "$work/account.json")"
load_auth="$(auth_file "$load_key" load)"
# One line per response: HTTP status followed by the full Server-Timing header value.
seq "$LOAD" | xargs -P 8 -I{} curl --silent --max-time 20 -o /dev/null \
  -w '%{http_code} %header{server-timing}\n' -H "@$load_auth" -- "$GDA_URL$data_path" > "$work/load.txt"
ok_count="$(awk '$1 == 200' "$work/load.txt" | wc -l)"
if (( ok_count != LOAD )); then echo "FAIL: only $ok_count of $LOAD load requests returned 200" >&2; exit 1; fi
awk '$1 == 200 {
  sub(/^200[[:space:]]+/, "")
  if (match($0, /(^|,)[[:space:]]*gateway;dur=[0-9]+([.][0-9]+)?[[:space:]]*(,|$)/)) {
    duration = substr($0, RSTART, RLENGTH)
    sub(/^.*gateway;dur=/, "", duration)
    sub(/[[:space:],]+$/, "", duration)
    print duration
  }
}' "$work/load.txt" | sort -n > "$work/timings.txt"
count="$(wc -l < "$work/timings.txt")"
if (( count != LOAD )); then echo "FAIL: $count of $LOAD responses carried a valid gateway duration" >&2; exit 1; fi
p50="$(awk -v n="$count" 'NR==int(n*0.50)+1' "$work/timings.txt")"
p95="$(awk -v n="$count" 'NR==int(n*0.95)+1' "$work/timings.txt")"
p99="$(awk -v n="$count" 'NR==int(n*0.99)+1' "$work/timings.txt")"
load_ended="$(date -u -d '+1 minute' +%Y-%m-%dT%H:%M:%SZ)"
echo "Gateway I/O wait (Server-Timing, ms) over $count successful responses: p50=$p50 p95=$p95 p99=$p99"
echo "(Workers freeze timers during CPU work, so Server-Timing is the gateway's I/O wait. Whole-invocation CPU percentiles are read below.)"

say "Revoke the first key; it stops working"
s="$(req DELETE "/v1/admin/accounts/$acct/keys/$key_id" admin)"; show "$s" "DELETE /v1/admin/accounts/$acct/keys/$key_id"; expect "$s" 200
s="$(req GET /v1/usage "$key")"; show "$s" "GET /v1/usage with the revoked key"; expect "$s" 401

say "Analytics Engine readback (waits for ingestion)"
for attempt in $(seq 1 12); do
  s="$(req GET '/v1/usage?breakdown=true' "$load_key")"
  if [[ "$s" == 200 ]] && jq -e '(.breakdown.rows | length) > 0' "$work/last.body" > /dev/null; then break; fi
  sleep 15
done
show "$s" "GET /v1/usage?breakdown=true ($load_acct)"
expect "$s" 200

if [[ -n "${GDA_CF_ANALYTICS_TOKEN:-}" && -n "${GDA_CF_ACCOUNT_ID:-}" && -n "${GDA_WORKER:-}" ]]; then
  say "Whole-invocation Worker CPU time (µs, p50/p90/p99; Workers Analytics, all routes) during the load window"
  query="$(jq -n --arg a "$GDA_CF_ACCOUNT_ID" --arg w "$GDA_WORKER" --arg s "$load_started" --arg u "$load_ended" '{
    query: "query($a:String!,$w:String!,$s:Time!,$u:Time!){viewer{accounts(filter:{accountTag:$a}){workersInvocationsAdaptive(limit:10,filter:{scriptName:$w,datetime_geq:$s,datetime_leq:$u}){dimensions{status}sum{requests}quantiles{cpuTimeP50 cpuTimeP90 cpuTimeP99}}}}}",
    variables: {a: $a, w: $w, s: $s, u: $u}}')"
  for attempt in $(seq 1 12); do
    cf_auth="$(auth_file "$GDA_CF_ANALYTICS_TOKEN" cf)"
    cpu="$(curl --silent --max-time 15 -H "@$cf_auth" -H 'Content-Type: application/json' \
      --data "$query" https://api.cloudflare.com/client/v4/graphql)"
    if jq -e '.data.viewer.accounts[0].workersInvocationsAdaptive | length > 0' <<<"$cpu" > /dev/null; then break; fi
    sleep 15
  done
  jq -c '.data.viewer.accounts[0].workersInvocationsAdaptive[] | {status: .dimensions.status, requests: .sum.requests, cpuMicros: .quantiles}' <<<"$cpu" | sed 's/^/  /'
fi

echo
echo "PROOF PASSED"
