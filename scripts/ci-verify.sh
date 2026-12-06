#!/usr/bin/env bash
# CI only: check that a deployed Worker serves this commit, then smoke-test its gateway.
#
# Usage: scripts/ci-verify.sh [health] <base URL without trailing slash>
# `health` stops after the /v1/health check (commit, version, D1) for a rollback, which serves an
# older commit: GITHUB_SHA is the commit that must be live and EXPECTED_VERSION its package version.
set -euo pipefail

mode=full
if [[ "${1:-}" == health ]]; then mode=health; shift; fi
base_url="${1:?Usage: scripts/ci-verify.sh [health] <base URL>}"
base_url="${base_url%/}"
: "${GITHUB_SHA:?GITHUB_SHA is not set}"
if [[ "$mode" == health ]]; then
  version="${EXPECTED_VERSION:?EXPECTED_VERSION is required with health}"
else
  version="$(node -p "require('./package.json').version")"
fi
body="$(mktemp "${RUNNER_TEMP:-/tmp}/game-data-api-verify.XXXXXX.json")"
headers="$body.headers"
trap 'rm -f -- "$body" "$headers"' EXIT

probe() {
  local method="$1" path="$2"
  curl --silent --show-error --max-time 10 --request "$method" --dump-header "$headers" \
    --output "$body" --write-out '%{http_code}' -- "$base_url$path"
}

get() { probe GET "$1"; }

header() { awk -v name="$1" 'tolower($1) == name ":" { sub(/\r$/, "", $2); print $2 }' "$headers"; }

require_request_id() {
  local path="$1" ray
  request_id="$(header x-request-id)"
  ray="$(header cf-ray)"
  # Cloudflare can use different colo suffixes on the incoming and outgoing Ray ID.
  if [[ ! "$ray" =~ ^[[:xdigit:]]{16}(-[[:alpha:]]{3})?$ || "${request_id%%-*}" != "${ray%%-*}" ]]; then
    echo "::error::$path did not return an X-Request-Id matching CF-Ray"
    exit 1
  fi
}

require_beacon() {
  local path="$1"
  if ! grep -Eq 'src="https://static\.cloudflareinsights\.com/beacon\.min\.js" data-cf-beacon="\{&quot;token&quot;:&quot;[[:xdigit:]]{32}&quot;\}"' "$body" ||
     ! grep -Eiq "^content-security-policy: .*script-src 'self' https://static\.cloudflareinsights\.com/beacon\.min\.js;.*connect-src 'self' https://cloudflareinsights\.com;" "$headers"; then
    echo "::error::$path did not include the Web Analytics beacon and its CSP allowances"
    exit 1
  fi
}

healthy=false
for attempt in {1..12}; do
  if status="$(get /v1/health)" && [[ "$status" == 200 ]] &&
     jq -e --arg commit "$GITHUB_SHA" --arg version "$version" \
       '.commit == $commit and .version == $version and .d1Reachable == true' "$body" > /dev/null; then
    jq . "$body"
    healthy=true
    break
  fi
  if [[ "$attempt" != 12 ]]; then sleep 5; fi
done
if [[ "$healthy" != true ]]; then
  echo "::error::$base_url did not return HTTP 200 with the expected version, commit, and D1 status"
  exit 1
fi
require_request_id /v1/health
if [[ "$mode" == health ]]; then
  echo "Health check passed: $base_url serves $GITHUB_SHA"
  exit 0
fi

status="$(get /v1/openapi.json)"
if [[ "$status" != 200 ]] || ! jq -e '.openapi == "3.1.0" and (.paths | has("/v1/usage"))' "$body" > /dev/null; then
  echo "::error::GET /v1/openapi.json returned $status or an unexpected document"; exit 1
fi
require_request_id /v1/openapi.json

# Record which common client User-Agents reach the Worker. The documented examples must;
# Cloudflare's edge refuses default Python urllib with 403 error 1010 on workers.dev.
# Retry like the health loop so one network blip cannot fail a deploy that already landed.
user_agent_status() {
  local status attempt
  for attempt in 1 2 3; do
    status="$(curl --silent --max-time 10 --user-agent "$1" --output /dev/null --write-out '%{http_code}' -- "$base_url/v1/health")" || status=000
    [[ "$status" == 200 ]] && break
    [[ "$attempt" != 3 ]] && sleep 3
  done
  echo "$status"
}
for agent in "my-game-app/1.0" "python-requests/2.32.3" "node" "curl/8.5.0"; do
  status="$(user_agent_status "$agent")"
  echo "User-Agent $agent: HTTP $status"
  if [[ "$status" != 200 ]]; then
    echo "::error::User-Agent $agent got HTTP $status from $base_url/v1/health"; exit 1
  fi
done
# Informational only: workers.dev refuses the default urllib User-Agent, which the docs explain.
status="$(curl --silent --max-time 10 --user-agent "Python-urllib/3.12" --output /dev/null --write-out '%{http_code}' -- "$base_url/v1/health")" || status=000
echo "User-Agent Python-urllib/3.12 (default urllib, informational): HTTP $status"
status="$(get /v1/account)"
if [[ "$status" != 401 ]] || ! jq -e '.error.code == "missing_api_key"' "$body" > /dev/null; then
  echo "::error::Unauthenticated GET /v1/account returned $status instead of 401 missing_api_key"; exit 1
fi
require_request_id /v1/account
if ! jq -e --arg request_id "$request_id" '.error.referenceId == $request_id' "$body" > /dev/null; then
  echo '::error::GET /v1/account did not include the same request ID in its JSON error'; exit 1
fi
status="$(get /v1/img/t_cover_big/co2fk7)"
if [[ "$status" != 403 ]] || ! jq -e '.error.code == "invalid_image_signature"' "$body" > /dev/null; then
  echo "::error::Unsigned image GET returned $status instead of 403 invalid_image_signature"; exit 1
fi
echo 'Gateway smoke passed: OpenAPI served, unauthenticated account and unsigned image GETs denied'

pages=(/ /pricing /docs /about /contact /terms /privacy /signup /signup/verify /dashboard)
if [[ "${EXPECT_PUBLIC_STATUS:-true}" == true ]]; then
  pages+=(/status)
  if [[ "$(get /v1/status)" != 200 ]] || ! jq -e '(.stores | length > 0) and (.endpoints | length > 0)' "$body" > /dev/null; then
    echo '::error::GET /v1/status did not return store and endpoint status'; exit 1
  fi
fi
for path in "${pages[@]}"; do
  if [[ "$(get "$path")" != 200 ]]; then
    echo "::error::GET $path did not return HTTP 200"; exit 1
  fi
  require_request_id "$path"
  require_beacon "$path"
done

if [[ "$(probe POST /signup/verify)" != 415 ]]; then
  echo '::error::POST /signup/verify without form content did not return HTTP 415'; exit 1
fi
require_request_id /signup/verify
require_beacon /signup/verify
if ! grep -Fq "<p>Request ID <code>$request_id</code></p>" "$body"; then
  echo '::error::The sign-in error page did not show its X-Request-Id'; exit 1
fi
echo 'Observability smoke passed: Web Analytics on all GET pages and the HTML error page, Ray IDs on API and HTML'
