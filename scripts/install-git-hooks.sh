#!/bin/sh
set -eu

[ -z "${CI:-}" ] || exit 0
prefix=$(git rev-parse --show-prefix 2>/dev/null) || exit 0
[ -z "$prefix" ] || exit 0

hooks_path=$(git config --get core.hooksPath || :)
[ "$hooks_path" != scripts/git-hooks ] || exit 0
if [ -n "$hooks_path" ]; then
  printf 'Gitleaks hook setup skipped because core.hooksPath is already configured.\n' >&2
  exit 0
fi

for hook in "$(git rev-parse --git-path hooks)"/*; do
  case "$hook" in
    *.sample) continue ;;
  esac
  if [ -f "$hook" ] && [ -x "$hook" ]; then
    printf 'Gitleaks hook setup skipped because the Git hooks directory already has an executable hook.\n' >&2
    exit 0
  fi
done

git config --local core.hooksPath scripts/git-hooks
