#!/usr/bin/env bash
# Package the client that was built and tested by npm test in this checkout.
set -euo pipefail

output="${1:?Usage: scripts/package-sdk.sh <output directory>}"
mkdir -p "$output"
filename="$(npm pack ./packages/client --ignore-scripts --pack-destination "$output" --json | jq -er '.[0].filename')"
cp packages/client/dist/openapi.json "$output/openapi.json"
(
  cd "$output"
  sha256sum "$filename" openapi.json > SHA256SUMS
)
