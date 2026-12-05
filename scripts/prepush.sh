#!/usr/bin/env bash
# Git supplies the old and new object IDs of every ref in this push on stdin.
set -euo pipefail

remote=${1:?Run through the Git pre-push hook.}
root=$(git rev-parse --show-toplevel)
cd "$root"
scratch=$(mktemp -d "${TMPDIR:-/tmp}/gda-prepush.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
export WRANGLER_SEND_METRICS=false

fail() { printf 'pre-push: %s\n' "$*" >&2; exit 1; }

bundle() {
  local environment=$1 size
  printf 'pre-push: Wrangler dry-run (%s) and Worker size\n' "$environment"
  NO_COLOR=1 FORCE_COLOR=0 node_modules/.bin/wrangler deploy --env "$environment" \
    --dry-run --outdir "$scratch/bundle-$environment" | tee "$scratch/wrangler.log"
  # Wrangler reports the complete gzip upload, including external Worker modules.
  size=$(awk '/^Total Upload: [0-9.]+ KiB \/ gzip: [0-9.]+ KiB$/ { print $7 }' "$scratch/wrangler.log")
  [[ -n "$size" ]] || fail "Could not read the $environment bundle size from Wrangler."
  # Cloudflare Workers Paid allows a 10 MiB gzip upload.
  awk -v size="$size" 'BEGIN { exit !(size <= 10240) }' ||
    fail "The $environment Worker bundle is ${size} KiB gzipped (limit 10240 KiB)."
}

check_tree() (
  local path worker=false wrangler=false sdk=false migrations=false types=false lint_all=false smoke=false
  local receiver=false ops=false
  local -a lint=() related=() coverage=()
  cd "$1"
  while IFS= read -r -d '' path; do
    case "$path" in
      *.sh|scripts/git-hooks/*)
        if [[ -f "$path" ]]; then bash -n "$path"; fi ;;
      *.ts|*.tsx|*.mts|*.js|*.mjs|*.cjs)
        if [[ -f "$path" ]]; then lint+=("$path"); fi ;;
    esac
    case "$path" in
      src/*) worker=true; types=true ;;
      test/*.ts|tsconfig.json|vitest.config.ts) types=true ;;
    esac
    case "$path" in
      src/*|test/*.ts|test/fixtures/*)
        # Vitest's related selector includes changed tests and their static importers.
        if [[ -f "$path" ]]; then related+=("$path"); fi ;;
    esac
    case "$path" in
      src/admission.ts|src/auth.ts|src/keys.ts|src/limiter.ts|src/plans.ts|src/routes.ts)
        # CI requires 100% in this group, so limiting coverage to changed files
        # preserves its threshold. Other groups use repository-wide averages.
        if [[ -f "$path" ]]; then coverage+=("--coverage.include=$path"); fi ;;
    esac
    case "$path" in
      src/openapi*|src/*/openapi.ts|src/public-api.ts|src/site/sdk*.ts|packages/client/*|scripts/build-client.mjs|scripts/package-sdk.sh|scripts/verify-sdk*.mjs|scripts/validate-openapi-examples.mjs)
        sdk=true ;;
      package.json|package-lock.json)
        worker=true; sdk=true; types=true; lint_all=true; smoke=true; ops=true; receiver=true ;;
      eslint.config.*) lint_all=true ;;
      wrangler.jsonc) wrangler=true; worker=true; migrations=true; smoke=true ;;
      migrations/*) migrations=true; smoke=true ;;
      vitest.config.ts|tsconfig.json) smoke=true ;;
      test/price-alert-receiver.node.mjs|src/site/price-alert-example.ts) receiver=true ;;
      scripts/optloop-scorecard*|test/fixtures/optloop-*.json) ops=true ;;
    esac
  done < "$scratch/changed"

  if ! $lint_all && ! $types && ! $worker && ! $sdk && ! $migrations && ! $smoke && ! $receiver && ! $ops &&
    ((${#lint[@]} == 0 && ${#related[@]} == 0)); then
    exit 0
  fi
  if cmp -s package-lock.json "$root/package-lock.json"; then
    [[ -x "$root/node_modules/.bin/wrangler" ]] || fail "Install the local tools with npm ci."
    ln -s "$root/node_modules" node_modules
  else
    # A different ref may require a different dependency tree.
    CI=1 npm ci --no-audit --no-fund
  fi

  if $lint_all; then
    npm run lint
  elif ((${#lint[@]})); then
    printf 'pre-push: ESLint (%s changed files)\n' "${#lint[@]}"
    node_modules/.bin/eslint --no-warn-ignored -- "${lint[@]}"
  fi
  if $types; then npm run typecheck; fi
  if $worker; then bundle staging; fi
  if $wrangler; then bundle production; fi
  if $migrations; then npm run db:migrate:local -- --persist-to "$1/.prepush-d1"; fi
  if $sdk; then
    npm run test:client
    mkdir -p "$1/.prepush-sdk"
    bash scripts/package-sdk.sh "$1/.prepush-sdk"
    node scripts/verify-sdk.mjs "$1/.prepush-sdk"
  fi
  if ((${#related[@]})); then
    printf 'pre-push: Worker tests related to %s changed files\n' "${#related[@]}"
    if ((${#coverage[@]})); then
      coverage=(--coverage --coverage.reporter=text-summary "${coverage[@]}")
    fi
    # Local worktrees share the host. D1 and Durable Object integration tests can queue behind
    # other runs, so allow them to finish while keeping the same selection and assertions.
    node_modules/.bin/vitest related --run --passWithNoTests --maxWorkers=4 --testTimeout=60000 "${coverage[@]}" "${related[@]}"
  fi
  if $smoke; then
    node_modules/.bin/vitest run --maxWorkers=4 test/health.test.ts test/gateway.test.ts
  fi
  if $ops; then npm run test:ops; fi
  if $receiver; then node --test test/price-alert-receiver.node.mjs; fi
)

while read -r local_ref local_sha remote_ref remote_sha; do
  # Deleted refs transmit no new content.
  if [[ "$local_sha" =~ ^0+$ ]]; then continue; fi
  tip=$(git rev-parse --verify "$local_sha^{commit}") ||
    fail "Cannot resolve $local_ref to a commit."
  printf 'pre-push: checking %s (%s)\n' "$remote_ref" "${tip:0:12}"
  command -v gitleaks >/dev/null || fail "Install Gitleaks 8.30.1."
  [[ "$(git rev-parse --is-shallow-repository)" == false ]] ||
    fail "Fetch full history before pushing so Gitleaks can check every pushed commit."

  main=$(git rev-parse --verify --quiet "refs/remotes/$remote/main^{commit}" ||
    git rev-parse --verify --quiet 'refs/remotes/origin/main^{commit}' || :)
  base=
  if [[ ! "$remote_sha" =~ ^0+$ ]]; then
    base=$(git rev-parse --verify "$remote_sha^{commit}") ||
      fail "Fetch $remote before pushing so the remote tip is available locally."
  elif [[ -n "$main" ]]; then
    base=$(git merge-base "$main" "$tip" || :)
  fi
  scan_range=$tip
  if [[ -n "$base" ]]; then scan_range="$base..$tip"; fi
  policy=${main:-$base}

  # As in CI, read the policy from the base and isolate the scan from local files.
  history="$scratch/history.git"
  if [[ ! -d "$history" ]]; then git clone --quiet --shared --bare . "$history"; fi
  if [[ -n "$policy" ]] && git cat-file -e "$policy:.gitleaks.toml" 2>/dev/null; then
    git show "$policy:.gitleaks.toml" > "$scratch/scan.toml"
  else
    printf '[extend]\nuseDefault = true\n' > "$scratch/scan.toml"
  fi
  if [[ -n "$policy" ]] && git cat-file -e "$policy:.gitleaksignore" 2>/dev/null; then
    git show "$policy:.gitleaksignore" > "$scratch/scan.ignore"
  else
    : > "$scratch/scan.ignore"
  fi
  gitleaks git "$history" --redact=100 --no-banner --ignore-gitleaks-allow \
    --config "$scratch/scan.toml" --gitleaks-ignore-path "$scratch/scan.ignore" \
    --log-opts="--text --diff-merges=first-parent $scan_range" </dev/null

  [[ -n "$base" ]] || base=$(git hash-object -t tree /dev/null)
  git diff --check "$base" "$tip"
  git diff --no-renames --name-only -z "$base" "$tip" > "$scratch/changed"
  if [[ -s "$scratch/changed" ]]; then
    snapshot=$(mktemp -d "$scratch/tree.XXXXXX")
    git archive "$tip" | tar -xf - -C "$snapshot"
    check_tree "$snapshot" </dev/null
  fi
done

printf 'pre-push: passed in %ss\n' "$SECONDS"
