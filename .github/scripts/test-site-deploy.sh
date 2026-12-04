#!/usr/bin/env bash
# Run with staging deploy credentials and the trusted main checkout.
set -euo pipefail
set +x

key="${1:?test site key required}"
sha="${2:?source SHA required}"
bundle="${3:?bundle path required}"
: "${CLOUDFLARE_ACCOUNT_ID:?Configure it in the staging GitHub environment}"
: "${CLOUDFLARE_API_TOKEN:?Configure it in the staging GitHub environment}"
: "${TEST_SITE_SIGNING_SEED:?Configure INGEST_TICKET_SECRET in the staging GitHub environment}"

umask 077
config="$(mktemp "$RUNNER_TEMP/test-site.XXXXXX.json")"
secret_file="$(mktemp "$RUNNER_TEMP/test-site-secrets.XXXXXX.json")"
trap 'rm -f -- "$config" "$secret_file"' EXIT

python3 -B .github/scripts/test_site_deploy.py "$key" "$sha" "$bundle" "$config" "$secret_file"
unset TEST_SITE_SIGNING_SEED

npx --no-install wrangler d1 migrations apply DB --config "$config" --remote
npx --no-install wrangler d1 execute DB --config "$config" --remote --command \
  "INSERT OR IGNORE INTO accounts (id, name, plan, created_at, updated_at)
   VALUES ('acct_testsitefixturea', 'Synthetic test-site account', 'free', datetime('now'), datetime('now'))"
npx --no-install wrangler deploy --config "$config" --secrets-file "$secret_file"
