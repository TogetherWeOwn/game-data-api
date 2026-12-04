#!/usr/bin/env bash
# Run the signed hourly Battle.net collector from a dedicated, reviewed revision.
set -euo pipefail
set +x

ops_dir=${GDA_COLLECTOR_DIR:-"$HOME/gda-collector"}
repo="$ops_dir/battlenet"
url=https://game-data-api-production.5150.workers.dev
action=${1:-run}
case "$action:$#" in
  run:0 | run:1 | pin:2) ;;
  *) echo 'Usage: run-battlenet-production.sh [run | pin <approved-sha>]' >&2; exit 2 ;;
esac

health=$(curl -fsS --max-time 10 "$url/v1/health")
if ! jq -e '.battlenetIngestEnabled == true' <<< "$health" > /dev/null; then
  if [[ "$action" == run ]]; then exit 0; fi
  echo 'Battle.net ingest must be enabled in production before pinning the collector' >&2
  exit 1
fi
live_sha=$(jq -er '
  select(.d1Reachable == true and .billing.mode == "live" and .billing.webhook == "verified")
  | .commit | select(test("^[0-9a-f]{40}$"))
' <<< "$health")

exec 9> "$ops_dir/battlenet.lock"
flock -n 9
if [[ "$action" == pin ]]; then
  if [[ "$2" != "$live_sha" ]]; then
    echo 'Approved collector revision must match the healthy production Worker' >&2
    exit 1
  fi
  if [[ ! -d "$repo/.git" ]]; then
    git clone --no-checkout https://github.com/TogetherWeOwn/game-data-api.git "$repo"
  fi
  git -C "$repo" fetch --no-tags origin "$live_sha"
  git -C "$repo" checkout --detach "$live_sha"
  exit 0
fi

head=$(git -C "$repo" rev-parse --verify HEAD)
if [[ "$head" != "$live_sha" ]] || ! git -C "$repo" diff --quiet "$head" -- scripts/collect-home-line.mjs scripts/collector-lib.mjs; then
  echo 'Battle.net collector must match the healthy production Worker revision' >&2
  exit 1
fi

source "${GDA_COLLECTOR_ENV_FILE:-$HOME/t3-handoff/secrets/game-data-api/ingest-production.env}"
[[ ${GDA_INGEST_URL%/} == "$url" ]]
export GDA_INGEST_URL="$url"
export GDA_INGEST_KEY="${GDA_INGEST_KEY_BATTLENET:?Production Battle.net collector key is required}"
export COLLECTOR_CONCURRENCY=3
unset INGEST_TICKET_SECRET GDA_INGEST_KEY_BATTLENET
exec node "$repo/scripts/collect-home-line.mjs" battlenet
