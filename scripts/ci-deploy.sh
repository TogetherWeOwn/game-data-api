#!/usr/bin/env bash
# CI only: apply remote D1 migrations, then deploy the Worker for one environment
# with the commit SHA and the Worker secrets set in that GitHub environment.
#
# Usage: scripts/ci-deploy.sh <staging|production>
# Unset secrets are left out of the upload. Removing a GitHub secret does not delete
# the deployed one: use `wrangler secret delete`.
set -euo pipefail
set +x # never trace: the secrets file holds credentials

env_name="${1:-}"
case "$env_name" in
  staging | production) ;;
  *) echo '::error::Usage: scripts/ci-deploy.sh <staging|production>'; exit 1 ;;
esac
: "${CLOUDFLARE_ACCOUNT_ID:?Configure CLOUDFLARE_ACCOUNT_ID in the GitHub environment}"
: "${CLOUDFLARE_API_TOKEN:?Configure CLOUDFLARE_API_TOKEN in the GitHub environment}"
: "${GITHUB_SHA:?GITHUB_SHA is not set}"

if [[ -n "${STRIPE_SECRET_KEY:-}" && ! "$STRIPE_SECRET_KEY" =~ ^(sk|rk)_test_ ]]; then
  echo '::error::STRIPE_SECRET_KEY must be a Stripe test-mode key; live billing is disabled'
  exit 1
fi
if [[ -n "${ADMIN_TOKEN_SHA256:-}" && ! "$ADMIN_TOKEN_SHA256" =~ ^[0-9a-f]{64}$ ]]; then
  echo '::error::ADMIN_TOKEN_SHA256 must be the 64-character lowercase hex SHA-256 of the operator token'
  exit 1
fi
if [[ "$env_name" == production ]]; then
  : "${ADMIN_TOKEN_SHA256:?Configure ADMIN_TOKEN_SHA256 in the production environment}"
  : "${PRODUCTION_URL:?Configure PRODUCTION_URL in the production environment}"
  : "${GH_TOKEN:?GH_TOKEN is required to confirm the commit is current on main}"
  : "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}"
fi

# Production deploys only the current main commit; checked before each production change.
require_current_main() {
  [[ "$env_name" == production ]] || return 0
  local main_sha
  main_sha="$(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/main" --jq .object.sha)"
  if [[ "$main_sha" != "$GITHUB_SHA" ]]; then
    echo "::error::main moved to $main_sha; release that commit's run instead"
    exit 1
  fi
}

umask 077
secrets_file="$(mktemp "${RUNNER_TEMP:-/tmp}/worker-secrets.XXXXXX.json")"
trap 'rm -f -- "$secrets_file"' EXIT
jq -n 'env | {ADMIN_TOKEN_SHA256, CF_ANALYTICS_TOKEN, IGDB_CLIENT_ID, IGDB_CLIENT_SECRET, IGDB_IMAGE_SIGNING_KEY,
    STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, INGEST_TICKET_SECRET, INGEST_KEY_EPIC, INGEST_KEY_GMG,
    INGEST_KEY_BATTLENET, INGEST_KEY_HUMBLE, INGEST_KEY_ALLYOUPLAY, INGEST_KEY_DREAMGAME,
    INGEST_KEY_NUUVEM, INGEST_KEY_NEWEGG, INGEST_KEY_MACGAMESTORE,
    INGEST_KEY_WINGAMESTORE, INGEST_KEY_GAMERSGATE, INGEST_KEY_GAMEBILLET,
    INGEST_KEY_GAMESPORIUM}
  | with_entries(select(.value != null and .value != ""))' > "$secrets_file"

require_current_main
npx --no-install wrangler d1 migrations apply DB --env "$env_name" --remote
require_current_main
npx --no-install wrangler deploy --env "$env_name" --var "BUILD_COMMIT:$GITHUB_SHA" --secrets-file "$secrets_file"
