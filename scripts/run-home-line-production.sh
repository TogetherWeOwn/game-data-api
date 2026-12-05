#!/usr/bin/env bash
# Run one signed hourly home-line collector against production from a dedicated, reviewed revision.
#   run-home-line-production.sh <store> [run | pin <approved-sha>]
# The store must be open in production health (`ingestStores`), and the pinned checkout must
# match the healthy production commit exactly before anything is posted.
set -euo pipefail
set +x

store=${1:-}
[[ "$store" =~ ^[a-z0-9]+$ ]] || { echo 'Usage: run-home-line-production.sh <store> [run | pin <approved-sha>]' >&2; exit 2; }
shift
ops_dir=${GDA_COLLECTOR_DIR:-"$HOME/gda-collector"}
repo="$ops_dir/$store"
url=https://game-data-api-production.5150.workers.dev
action=${1:-run}
case "$action:$#" in
  run:0 | run:1 | pin:2) ;;
  *) echo "Usage: run-home-line-production.sh $store [run | pin <approved-sha>]" >&2; exit 2 ;;
esac

health=$(curl -fsS --max-time 10 "$url/v1/health")
if ! jq -e --arg store "$store" '
  ((.ingestStores // []) | index($store)) != null or ($store == "battlenet" and .battlenetIngestEnabled == true)
' <<< "$health" > /dev/null; then
  if [[ "$action" == run ]]; then exit 0; fi
  echo "$store ingest must be enabled in production before pinning the collector" >&2
  exit 1
fi
live_sha=$(jq -er '
  select(.d1Reachable == true and .billing.mode == "live" and .billing.webhook == "verified")
  | .commit | select(test("^[0-9a-f]{40}$"))
' <<< "$health") || {
  echo "$store collector requires reachable production D1, verified live billing and a commit SHA" >&2
  exit 1
}

if [[ "$action" == pin ]]; then
  if [[ "$2" != "$live_sha" ]]; then
    echo 'Approved collector revision must match the healthy production Worker' >&2
    exit 1
  fi
  mkdir -p -- "$ops_dir"
fi
exec 9> "$ops_dir/$store.lock"
flock -n 9 || { echo "$store collector is already running or being pinned" >&2; exit 1; }
if [[ "$action" == pin ]]; then
  if [[ ! -d "$repo/.git" ]]; then
    git clone --no-checkout https://github.com/TogetherWeOwn/game-data-api.git "$repo"
  fi
  git -C "$repo" fetch --no-tags origin "$live_sha"
  git -C "$repo" checkout --detach "$live_sha"
  exit 0
fi

head=$(git -C "$repo" rev-parse --verify HEAD)
if [[ "$head" != "$live_sha" ]] || ! git -C "$repo" diff --quiet "$head"; then
  echo "$store collector must match the healthy production Worker revision" >&2
  exit 1
fi

upper=${store^^}
key_var="GDA_INGEST_KEY_$upper"
# shellcheck source=/dev/null
source "${GDA_COLLECTOR_ENV_FILE:-$HOME/t3-handoff/secrets/game-data-api/ingest-production.env}"
configured_url=${GDA_INGEST_URL:-}
if [[ "${configured_url%/}" != "$url" ]]; then
  echo "$store collector credentials must be configured for production" >&2
  exit 1
fi
export GDA_INGEST_URL="$url"
export GDA_INGEST_KEY="${!key_var:?Production $store collector key is required}"
if [[ "$store" == battlenet ]]; then export COLLECTOR_CONCURRENCY=3; fi
# The collector only needs its own key: drop every other credential the env file carried.
mapfile -t credentials < <(compgen -v | grep -E '^(GDA_INGEST_KEY_|INGEST_TICKET_SECRET)' || true)
unset "${credentials[@]}"
exec node "$repo/scripts/collect-home-line.mjs" "$store"
