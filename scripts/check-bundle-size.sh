#!/usr/bin/env bash
# Fails when a Worker bundle would exceed Cloudflare's upload limit, before a deploy finds out.
# Usage: scripts/check-bundle-size.sh [environment ...]   (default: staging production)
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
export WRANGLER_SEND_METRICS=false

scratch=$(mktemp -d "${TMPDIR:-/tmp}/gda-bundle.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT

if [[ $# -eq 0 ]]; then set -- staging production; fi
for environment in "$@"; do
  NO_COLOR=1 FORCE_COLOR=0 node_modules/.bin/wrangler deploy --env "$environment" \
    --dry-run --outdir "$scratch/bundle-$environment" > "$scratch/wrangler.log"
  # Wrangler reports the complete gzip upload, including external Worker modules.
  size=$(awk '/^Total Upload: [0-9.]+ KiB \/ gzip: [0-9.]+ KiB$/ { print $7 }' "$scratch/wrangler.log")
  if [[ -z "$size" ]]; then
    cat "$scratch/wrangler.log" >&2
    echo "check-bundle-size: could not read the $environment bundle size from Wrangler" >&2
    exit 1
  fi
  # Cloudflare Workers Paid allows a 10 MiB gzip upload.
  if ! awk -v size="$size" 'BEGIN { exit !(size <= 10240) }'; then
    echo "check-bundle-size: the $environment Worker bundle is ${size} KiB gzipped (limit 10240 KiB)" >&2
    exit 1
  fi
  echo "check-bundle-size: $environment ${size} KiB gzipped (limit 10240 KiB)"
done
