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

# Reserve the rest of the 5,000-row disposable-database budget for bounded proofs.
budget_args=(--max 4000)
if [[ "${AVAILABILITY_PROOF:-}" == true ]]; then budget_args+=(--fixture test/fixtures/catalog/release-availability.sql); fi
env -u CLOUDFLARE_API_TOKEN -u TEST_SITE_SIGNING_SEED \
  node scripts/ci-d1-row-budget.mjs "$bundle/migrations" "${budget_args[@]}"

umask 077
config="$(mktemp "$RUNNER_TEMP/test-site.XXXXXX.json")"
secret_file="$(mktemp "$RUNNER_TEMP/test-site-secrets.XXXXXX.json")"
deploy_log="$(mktemp "$RUNNER_TEMP/test-site-deploy.XXXXXX.log")"
trap 'rm -f -- "$config" "$secret_file" "$deploy_log"' EXIT

python3 -B .github/scripts/test_site_deploy.py "$key" "$sha" "$bundle" "$config" "$secret_file"
unset TEST_SITE_SIGNING_SEED

npx --no-install wrangler d1 migrations apply DB --config "$config" --remote
cp .github/scripts/test-site-worker.mjs "$bundle/worker/test-site-worker.mjs"
for delay in 2 4 8 0; do
  if npx --no-install wrangler deploy --config "$config" --secrets-file "$secret_file" 2>&1 | tee "$deploy_log"; then
    exit 0
  fi
  # The Worker upload can succeed before the workers.dev endpoint sees it.
  if [[ "$delay" == 0 ]] ||
     ! grep -Eq '/workers/scripts/ts-game-data-api-[a-z0-9]+-api/subdomain\)' "$deploy_log" ||
     ! grep -Fq '[code: 10007]' "$deploy_log"; then
    exit 1
  fi
  echo "Worker subdomain is still propagating. Retrying deploy in ${delay}s."
  sleep "$delay"
done
