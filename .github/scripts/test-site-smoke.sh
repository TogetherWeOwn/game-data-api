#!/usr/bin/env bash
set -euo pipefail
url="${1:?workers.dev URL required}"
sha="${2:?source SHA required}"
body="$(mktemp "$RUNNER_TEMP/test-site-smoke.XXXXXX.json")"
trap 'rm -f -- "$body"' EXIT

get() {
  curl --silent --show-error --max-time 10 --user-agent 'game-data-api-test-site-smoke/1.0' \
    --output "$body" --write-out '%{http_code}' -- "$url$1"
}

probe() {
  check='D1 health and commit'
  [[ "$(get /v1/health)" == 200 ]] &&
    jq -e --arg sha "$sha" '.commit == $sha and .d1Reachable == true' "$body" > /dev/null || return 1
  check='OpenAPI'
  [[ "$(get /v1/openapi.json)" == 200 ]] && jq -e '.openapi == "3.1.0"' "$body" > /dev/null || return 1
  check='API-key gate'
  [[ "$(get /v1/account)" == 401 ]] && jq -e '.error.code == "missing_api_key"' "$body" > /dev/null || return 1
  check='image signature gate'
  [[ "$(get /v1/img/t_cover_big/co2fk7)" == 403 ]] && jq -e '.error.code == "invalid_image_signature"' "$body" > /dev/null
}

for attempt in {1..24}; do
  if probe; then
    echo "Test site passed on $url at $sha: D1 health, OpenAPI, API-key gate, image signature gate"
    exit 0
  fi
  if [[ "$attempt" == 24 ]]; then break; fi
  sleep 5
done
echo "::error::$check failed on $url at $sha after $attempt attempts"
exit 1
