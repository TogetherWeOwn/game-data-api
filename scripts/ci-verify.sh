#!/usr/bin/env bash
# CI only: check that a deployed Worker serves this commit, then smoke-test its gateway.
#
# Usage: scripts/ci-verify.sh <base URL without trailing slash>
set -euo pipefail

base_url="${1:?Usage: scripts/ci-verify.sh <base URL>}"
base_url="${base_url%/}"
: "${GITHUB_SHA:?GITHUB_SHA is not set}"
version="$(node -p "require('./package.json').version")"
body="$(mktemp "${RUNNER_TEMP:-/tmp}/game-data-api-verify.XXXXXX.json")"
trap 'rm -f -- "$body"' EXIT

get() { curl --silent --show-error --max-time 10 --output "$body" --write-out '%{http_code}' -- "$base_url$1"; }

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

status="$(get /v1/openapi.json)"
if [[ "$status" != 200 ]] || ! jq -e '.openapi == "3.1.0" and (.paths | has("/v1/usage"))' "$body" > /dev/null; then
  echo "::error::GET /v1/openapi.json returned $status or an unexpected document"; exit 1
fi
status="$(get /v1/account)"
if [[ "$status" != 401 ]] || ! jq -e '.error.code == "missing_api_key"' "$body" > /dev/null; then
  echo "::error::Unauthenticated GET /v1/account returned $status instead of 401 missing_api_key"; exit 1
fi
status="$(get /v1/img/t_cover_big/co2fk7)"
if [[ "$status" != 403 ]] || ! jq -e '.error.code == "invalid_image_signature"' "$body" > /dev/null; then
  echo "::error::Unsigned image GET returned $status instead of 403 invalid_image_signature"; exit 1
fi
echo 'Gateway smoke passed: OpenAPI served, unauthenticated account and unsigned image GETs denied'
