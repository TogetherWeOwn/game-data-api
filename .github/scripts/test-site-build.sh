#!/usr/bin/env bash
# Run in the unprivileged job. The deploy job only receives the bundle and SQL.
set -euo pipefail

output="${1:?bundle output path required}"
mkdir -p "$output/migrations" "$output/worker"
build_dir="$(mktemp -d)"
trap 'rm -rf -- "$build_dir"' EXIT
WRANGLER_SEND_METRICS=false npx --no-install wrangler deploy --env staging --dry-run --outdir "$build_dir"
cp "$build_dir/index.js" "$output/worker/index.js"
cp migrations/*.sql "$output/migrations/"
cp test/fixtures/catalog/product-relationships-site.sql "$output/migrations/9000_product_relationships_fixture.sql"
