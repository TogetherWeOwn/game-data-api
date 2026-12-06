#!/usr/bin/env bash
# CI only: apply remote D1 migrations, then deploy the Worker for one environment
# with the commit SHA and the Worker secrets set in that GitHub environment.
#
# Usage: scripts/ci-deploy.sh <staging|production>
# Unset secrets are left out of the upload. Removing a GitHub secret does not delete
# the deployed one, so billing is switched by the BILLING var every deploy sets: "on" only
# with STRIPE_SECRET_KEY set here, so removing the Stripe secrets and redeploying turns it off.
set -euo pipefail
set +x # never trace: the secrets file holds credentials

env_name="${1:-}"
case "$env_name" in
  staging | production) ;;
  *) echo '::error::Usage: scripts/ci-deploy.sh <staging|production>'; exit 1 ;;
esac
: "${CLOUDFLARE_ACCOUNT_ID:?Configure CLOUDFLARE_ACCOUNT_ID in the GitHub environment}"
: "${CLOUDFLARE_API_TOKEN:?Configure CLOUDFLARE_API_TOKEN in the GitHub environment}"
if [[ ! "${CF_WEB_ANALYTICS_TOKEN:-}" =~ ^[0-9a-f]{32}$ ]]; then
  echo '::error::Configure the Web Analytics site token as CF_WEB_ANALYTICS_TOKEN in this GitHub environment'
  exit 1
fi
: "${GITHUB_SHA:?GITHUB_SHA is not set}"
: "${GITHUB_RUN_ID:?GITHUB_RUN_ID is not set}" "${GITHUB_RUN_ATTEMPT:?GITHUB_RUN_ATTEMPT is not set}"

# One Stripe mode per environment, like API keys: staging is test-only, production is
# live-only, so billing state never crosses modes. On production, setting the live key,
# webhook secret and all three price ids together is the live switch; a partial set fails.
stripe_vars=(STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET STRIPE_PRICE_STARTER STRIPE_PRICE_PRO STRIPE_PRICE_BUSINESS)
stripe_set=0
for stripe_var in "${stripe_vars[@]}"; do [[ -n "${!stripe_var:-}" ]] && stripe_set=$((stripe_set + 1)); done
# Wrangler keeps secrets a deploy leaves out, so a partial set could pair new values with
# old ones. Billing secrets are uploaded all together or not at all.
if [[ "$env_name" == production && "$stripe_set" -ne 0 && "$stripe_set" -ne ${#stripe_vars[@]} ]]; then
  echo "::error::Set all of ${stripe_vars[*]} together in the production environment (found $stripe_set of ${#stripe_vars[@]})"
  exit 1
fi
if [[ "$stripe_set" -ne 0 && -z "${STRIPE_SECRET_KEY:-}" ]]; then
  echo '::error::Stripe webhook or price secrets are set without STRIPE_SECRET_KEY'
  exit 1
fi
if [[ -n "${STRIPE_SECRET_KEY:-}" ]]; then
  if [[ "$env_name" == production ]]; then
    stripe_key_pattern='^(sk|rk)_live_'
  else
    stripe_key_pattern='^(sk|rk)_test_'
  fi
  if [[ ! "$STRIPE_SECRET_KEY" =~ $stripe_key_pattern ]]; then
    echo "::error::STRIPE_SECRET_KEY must be a $([[ "$env_name" == production ]] && echo live || echo test)-mode Stripe secret key on $env_name"
    exit 1
  fi
  if [[ ! "${STRIPE_WEBHOOK_SECRET:-}" =~ ^whsec_ ]]; then
    echo '::error::STRIPE_SECRET_KEY needs STRIPE_WEBHOOK_SECRET (whsec_...) of the same mode, or payments could not be fulfilled'
    exit 1
  fi
fi
for price_var in STRIPE_PRICE_STARTER STRIPE_PRICE_PRO STRIPE_PRICE_BUSINESS; do
  if [[ -n "${!price_var:-}" && ! "${!price_var}" =~ ^price_[A-Za-z0-9_]+$ ]]; then
    echo "::error::$price_var must be a Stripe price id (price_...)"
    exit 1
  fi
done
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

# Production deploys only the current main commit, or the one SHA the release owner pinned in
# the `production-release` tag while main still contains it; checked before each production change.
require_current_main() {
  [[ "$env_name" == production ]] || return 0
  local main_sha status pin
  main_sha="$(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/main" --jq .object.sha)"
  [[ "$main_sha" == "$GITHUB_SHA" ]] && return 0
  pin="$(gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/production-release" --jq .object.sha 2>/dev/null || true)"
  [[ "$pin" == "$GITHUB_SHA" ]] && status="$(gh api "repos/$GITHUB_REPOSITORY/compare/$GITHUB_SHA...main" --jq .status)" && [[ "$status" == ahead ]] && return 0
  echo "::error::main moved to $main_sha; release that commit's run, or pin this SHA with the production-release tag"; exit 1
}

billing=off
[[ -n "${STRIPE_SECRET_KEY:-}" ]] && billing=on
echo "Billing: $billing"
public_status=off
if [[ "$env_name" != production && -n "${CF_STATUS_LOGS_TOKEN:-}" ]]; then
  echo '::error::The account-wide status logs credential is production-only'; exit 1
fi
[[ -n "${CF_STATUS_LOGS_TOKEN:-}" ]] && public_status=on
battlenet_ingest=off
if [[ "${BATTLENET_INGEST:-}" == on ]]; then
  : "${INGEST_KEY_BATTLENET:?Battle.net ingest requires its collector key}"
  if [[ "$env_name" == production ]]; then
    : "${INGEST_TICKET_SECRET_BATTLENET:?Battle.net production ingest requires its dedicated ticket secret}"
  else
    : "${INGEST_TICKET_SECRET_BATTLENET:-${INGEST_TICKET_SECRET:?Battle.net staging ingest requires a ticket secret}}"
  fi
  battlenet_ingest=on
fi

# Per-store home-line ingest, off by default. Each store listed in INGEST_STORES needs its collector
# key and, on production, its dedicated ticket secret (the Worker never accepts the shared one there).
ingest_stores=off
if [[ -n "${INGEST_STORES:-}" && "$INGEST_STORES" != off ]]; then
  if [[ "$INGEST_STORES" == *$'\n'* || "$INGEST_STORES" == *$'\r'* ]]; then
    echo '::error::INGEST_STORES must be a single comma-separated line'; exit 1
  fi
  declare -A listed=()
  IFS=, read -ra requested <<< "$INGEST_STORES"
  for store in "${requested[@]}"; do
    store="${store#"${store%%[![:space:]]*}"}"
    store="${store%"${store##*[![:space:]]}"}"
    # Battle.net and eShop keep their own switches; anything else must be a home-line adapter.
    if [[ ! "$store" =~ ^[a-z0-9]+$ || "$store" == battlenet || "$store" == eshop ]] ||
      ! grep -rqs -- 'fetchStep: "home_proxy"' "src/stores/$store"; then
      echo "::error::INGEST_STORES entry '$store' is not a home-line store id"; exit 1
    fi
    upper="${store^^}"
    key_var="INGEST_KEY_$upper"
    secret_var="INGEST_TICKET_SECRET_$upper"
    : "${!key_var:?$store ingest requires $key_var}"
    if [[ "$env_name" == production ]]; then
      : "${!secret_var:?$store production ingest requires $secret_var}"
    elif [[ -z "${!secret_var:-}" ]]; then
      : "${INGEST_TICKET_SECRET:?$store staging ingest requires a ticket secret}"
    fi
    listed[$store]=1
  done
  ingest_stores="$(printf '%s\n' "${!listed[@]}" | sort | paste -sd, -)"
fi
echo "Ingest stores: $ingest_stores"

eshop_price_ingest=off
if [[ "${ESHOP_PRICE_INGEST:-}" == on ]]; then
  : "${INGEST_KEY_ESHOP:?eShop price ingest requires its collector key}"
  : "${INGEST_TICKET_SECRET_ESHOP:?eShop price ingest requires its dedicated ticket secret}"
  eshop_price_ingest=on
fi

umask 077
secrets_file="$(mktemp "${RUNNER_TEMP:-/tmp}/worker-secrets.XXXXXX.json")"
trap 'rm -f -- "$secrets_file"' EXIT
jq -n 'env | {ADMIN_TOKEN_SHA256, CF_ANALYTICS_TOKEN, CF_STATUS_LOGS_TOKEN, IGDB_CLIENT_ID, IGDB_CLIENT_SECRET, IGDB_IMAGE_SIGNING_KEY,
    STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_STARTER, STRIPE_PRICE_PRO, STRIPE_PRICE_BUSINESS,
    INGEST_TICKET_SECRET, INGEST_TICKET_SECRET_BATTLENET, INGEST_TICKET_SECRET_ESHOP, INGEST_TICKET_SECRET_GMG, INGEST_TICKET_SECRET_HUMBLE,
    INGEST_KEY_EPIC, INGEST_KEY_ESHOP, INGEST_KEY_GMG,
    INGEST_KEY_BATTLENET, INGEST_KEY_HUMBLE, INGEST_KEY_ALLYOUPLAY, INGEST_KEY_DREAMGAME,
    INGEST_KEY_NUUVEM, INGEST_KEY_NEWEGG, INGEST_KEY_MACGAMESTORE,
    INGEST_KEY_WINGAMESTORE, INGEST_KEY_GAMERSGATE, INGEST_KEY_GAMEBILLET,
    INGEST_KEY_GAMESPORIUM, INGEST_KEY_AGE_RATINGS, INGEST_KEY_STEAM_SALE_CALENDAR,
    INGEST_KEY_FIREFLOWER, INGEST_KEY_PLAYSUM, INGEST_KEY_ROCKSTAR, INGEST_KEY_ZAPAGAMES}
  | with_entries(select(.value != null and .value != ""))' > "$secrets_file"

sdk_dir="${RUNNER_TEMP:?RUNNER_TEMP is not set}/sdk"
sdk_filename="togetherweown-game-data-client-$(node -p "require('./packages/client/package.json').version").tgz"
sdk_revision="$(cd "$sdk_dir" && sha256sum "$sdk_filename" openapi.json | cmp - SHA256SUMS && sha256sum SHA256SUMS | cut -d ' ' -f 1)"
data_bucket="$(jq -er --arg env "$env_name" '.env[$env].r2_buckets[] | select(.binding == "DATA") | .bucket_name' wrangler.jsonc)"
require_current_main
pending_migrations="$(npx --no-install wrangler d1 migrations list DB --env "$env_name" --remote)"
for migration in migrations/*.sql; do
  migration_name="${migration##*/}"
  [[ "$pending_migrations" == *"$migration_name"* ]] || continue
  if [[ "$migration_name" != 0026_price_history.sql && "$migration_name" != 0027_price_history_candidates.sql ]] &&
    ! grep -Fxq -- '-- d1: planned index build' "$migration"; then
    continue
  fi
  if [[ "${D1_PLANNED_MIGRATION_ATTEMPT:-}" != "$GITHUB_RUN_ID.$GITHUB_RUN_ATTEMPT" ]]; then
    echo "::error::$migration_name needs a planned $env_name D1 migration attempt"
    exit 1
  fi
done
# Staging row-write budget (COST-TEST-SEED-D1-GUARD): a planned attempt is the only way past it.
if [[ "$env_name" == staging && "${D1_PLANNED_MIGRATION_ATTEMPT:-}" != "$GITHUB_RUN_ID.$GITHUB_RUN_ATTEMPT" ]]; then
  node scripts/ci-d1-row-budget.mjs migrations --max 100000 --pending "$pending_migrations"
fi
node scripts/ci-r2-export-retention.mjs "$data_bucket"
for file in "$sdk_filename" openapi.json SHA256SUMS; do
  require_current_main
  npx --no-install wrangler r2 object put "$data_bucket/sdk/$sdk_revision/$file" --env "$env_name" --remote --file "$sdk_dir/$file"
done
require_current_main
for queue in "game-data-api-$env_name-alerts" "game-data-api-$env_name-altdlq" "game-data-api-$env_name-news"; do
  if ! info="$(npx --no-install wrangler queues info "$queue" --env "$env_name" 2>&1)"; then
    if [[ "$info" != *"Queue \"$queue\" does not exist."* ]]; then
      printf '%s\n' "$info" >&2
      exit 1
    fi
    require_current_main
    npx --no-install wrangler queues create "$queue" --env "$env_name"
  fi
done
require_current_main
npx --no-install wrangler d1 migrations apply DB --env "$env_name" --remote
require_current_main
npx --no-install wrangler deploy --env "$env_name" --var "BUILD_COMMIT:$GITHUB_SHA" --secrets-file "$secrets_file" --var "DEPLOY_ID:$GITHUB_RUN_ID.$GITHUB_RUN_ATTEMPT" --var "BILLING:$billing" --var "CF_WEB_ANALYTICS_TOKEN:$CF_WEB_ANALYTICS_TOKEN" --var "PUBLIC_STATUS:$public_status" --var "SDK_RELEASE:$sdk_revision" --var "STRIPE_PORTAL_CONFIGURATION:${STRIPE_PORTAL_CONFIGURATION:-}" --var "STRIPE_UPGRADE_CONFIGURATION:${STRIPE_UPGRADE_CONFIGURATION:-}" --var "BATTLENET_INGEST:$battlenet_ingest" --var "INGEST_STORES:$ingest_stores" --var "ESHOP_PRICE_INGEST:$eshop_price_ingest" --var "SALE_CALENDAR:${SALE_CALENDAR:-on}" --var "STEAM_NEWS:${STEAM_NEWS:-off}" --var "GOG_US_HOT_PILOT_DAY:${GOG_US_HOT_PILOT_DAY:-off}" --var "EA_SUBSCRIPTION_WRITE_PILOT:${EA_SUBSCRIPTION_WRITE_PILOT:-off}" --var "NEWS_PAID_READ:${NEWS_PAID_READ:-off}" --var "NEWS_WEBHOOKS:${NEWS_WEBHOOKS:-off}" --var "PUBLISHER_NEWS:${PUBLISHER_NEWS:-off}"

# Job summary: the live and previous Worker versions with their BUILD_COMMITs, for .github/workflows/rollback.yml. Never fails the deploy.
node scripts/ci-rollback.mjs record "$env_name" || echo "::warning::Could not record the rollback target in the job summary"
