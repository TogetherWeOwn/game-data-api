#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

mode=()
if [ "${1:-}" = "--check" ]; then
  mode=(--check)
  shift
fi

if [ -n "${1:-}" ]; then
  base=$1
elif [ -n "${GITHUB_ACTIONS:-}" ]; then
  # actions/checkout fetches one commit; fetch its parent too.
  git fetch --quiet --no-tags --depth=2 origin "$(git rev-parse HEAD)"
  base=$(git rev-parse HEAD^1)
else
  base=$(git merge-base HEAD origin/main 2>/dev/null || git rev-parse --verify -q HEAD~1 || git hash-object -t tree /dev/null)
fi

files=()
while IFS= read -r -d '' file; do
  [ -f "$file" ] && files+=("$file")
done < <({ git diff -z --name-only --diff-filter=d "$base"; git ls-files -z --others --exclude-standard; } | sort -zu)

if [ ${#files[@]} -eq 0 ]; then
  echo "fmt: nothing changed against $base"
  exit 0
fi
exec npx --no-install oxfmt "${mode[@]}" --no-error-on-unmatched-pattern -- "${files[@]}"
