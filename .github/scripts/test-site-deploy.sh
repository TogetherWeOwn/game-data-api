#!/usr/bin/env bash
# Run with staging secrets and the trusted main checkout.
set -euo pipefail
set +x

key="${1:?test site key required}"
sha="${2:?source SHA required}"
bundle="${3:?bundle path required}"
: "${CLOUDFLARE_ACCOUNT_ID:?Configure it in the staging GitHub environment}"
: "${CLOUDFLARE_API_TOKEN:?Configure it in the staging GitHub environment}"
if [[ -n "${STRIPE_SECRET_KEY:-}" && ! "$STRIPE_SECRET_KEY" =~ ^(sk|rk)_test_ ]]; then
  echo '::error::Test sites require a Stripe test-mode secret'
  exit 1
fi

umask 077
config="$(mktemp "$RUNNER_TEMP/test-site.XXXXXX.json")"
secret_file="$(mktemp "$RUNNER_TEMP/test-site-secrets.XXXXXX.json")"
trap 'rm -f -- "$config" "$secret_file"' EXIT

python3 .github/scripts/test_site_deploy.py "$key" "$sha" "$bundle" "$config"
jq -n 'env | with_entries(select(
  (.key | test("^(ADMIN_TOKEN_SHA256|CF_ANALYTICS_TOKEN|IGDB_CLIENT_ID|IGDB_CLIENT_SECRET|IGDB_IMAGE_SIGNING_KEY|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET|STRIPE_PRICE_(STARTER|PRO|BUSINESS)|INGEST_TICKET_SECRET|INGEST_KEY_[A-Z0-9_]+)$"))
  and .value != ""
))' > "$secret_file"

npx --no-install wrangler d1 migrations apply DB --config "$config" --remote
npx --no-install wrangler d1 execute DB --config "$config" --remote --command \
  "INSERT OR IGNORE INTO accounts (id, name, plan, created_at, updated_at)
   VALUES ('acct_testsitefixturea', 'Synthetic test-site account', 'free', datetime('now'), datetime('now'))"
npx --no-install wrangler deploy --config "$config" --secrets-file "$secret_file"
