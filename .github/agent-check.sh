#!/usr/bin/env bash
# One command per named check, the same locally and in .github/workflows/agent-check.yml.
# The names must match that workflow's options. `fmt` is excluded because make fmt is
# diff-based (HEAD^1 in CI vs origin/main locally) and rewrites tracked files in place.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
if [ "$#" -ne 1 ]; then
  echo "usage: agent-check.sh lint|typecheck" >&2
  exit 64
fi
case "$1" in
  lint)
    make deps
    make lint
    ;;
  typecheck)
    make deps
    make typecheck
    ;;
  *)
    echo "usage: agent-check.sh lint|typecheck" >&2
    exit 64
    ;;
esac
