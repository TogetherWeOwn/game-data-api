#!/usr/bin/env bash
set -euo pipefail

base_sha=${1:?Pass the pull request base SHA.}
worker=none sdk=false migrations=false site_ops=false
paths="$RUNNER_TEMP/pr-changed-paths"

# The first parent is the exact base used in the checkout's PR merge.
# Disable rename detection so we classify both the old and new names.
if [[ "$(git rev-parse --verify HEAD^1)" != "$base_sha" ]] ||
   ! git diff --name-status --no-renames -z "$base_sha" HEAD > "$paths"; then
  echo '::warning::Could not compare the PR merge result to its base; running all checks'
  worker=full sdk=true migrations=true site_ops=true
else
  while IFS= read -r -d '' status && IFS= read -r -d '' path; do
    case "$path" in
      .github/scripts/*|.github/workflows/test-site*.yml) site_ops=true ;;
    esac

    case "$path" in
      .github/*|migrations/*|src/shared/*|packages/shared/*|shared/*|lib/*|packages/client/package.json)
        worker=full sdk=true migrations=true ;;
      docs/*|*.md)
        ;;
      src/catalog/*.ts|src/requirements/*.ts|src/availability/*.ts|src/stores/*.ts)
        # These areas have dedicated tests and static import paths. All shared
        # and release-sensitive code still runs the full coverage suite.
        [[ "$worker" == full ]] || worker=related
        [[ "$status" == A || "$status" == M ]] || worker=full
        sdk=true ;;
      src/*)
        # SDK generation loads the Worker's OpenAPI code.
        worker=full sdk=true ;;
      test/catalog*.test.ts|test/system-requirements*.test.ts|test/*evidence.test.ts|test/release-availability.test.ts|test/xbox360-mappings.test.ts)
        [[ "$worker" == full ]] || worker=related
        [[ "$status" == A || "$status" == M ]] || worker=full ;;
      test/*)
        worker=full ;;
      packages/client/*|scripts/build-client.mjs|scripts/package-sdk.sh|scripts/validate-openapi-examples.mjs|scripts/verify-sdk.mjs)
        sdk=true ;;
      *)
        # Root configs, scripts and new areas may affect the whole build.
        worker=full sdk=true migrations=true ;;
    esac
  done < "$paths"
fi

printf 'worker=%s\nsdk=%s\nmigrations=%s\nsite_ops=%s\n' "$worker" "$sdk" "$migrations" "$site_ops" >> "$GITHUB_OUTPUT"
