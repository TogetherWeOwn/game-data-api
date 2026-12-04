#!/usr/bin/env bash
set -euo pipefail
url="${1:?workers.dev URL required}"
sha="${2:?source SHA required}"
body="$(mktemp "$RUNNER_TEMP/test-site-smoke.XXXXXX.json")"
trap 'rm -f -- "$body"' EXIT

get() { curl --silent --show-error --max-time 10 --output "$body" --write-out '%{http_code}' -- "$url$1"; }
for attempt in {1..12}; do
  if [[ "$(get /v1/health)" == 200 ]] &&
     jq -e --arg sha "$sha" '.commit == $sha and .d1Reachable == true' "$body" > /dev/null; then
    break
  fi
  if [[ "$attempt" == 12 ]]; then
    echo "::error::$url did not serve $sha with a reachable D1 database"
    exit 1
  fi
  sleep 5
done
[[ "$(get /v1/openapi.json)" == 200 ]]
jq -e '.openapi == "3.1.0"' "$body" > /dev/null
[[ "$(get /v1/account)" == 401 ]]
jq -e '.error.code == "missing_api_key"' "$body" > /dev/null
[[ "$(get /v1/img/t_cover_big/co2fk7)" == 403 ]]
jq -e '.error.code == "invalid_image_signature"' "$body" > /dev/null
echo "Test site passed on $url at $sha: D1 health, OpenAPI, API-key gate, image signature gate"
