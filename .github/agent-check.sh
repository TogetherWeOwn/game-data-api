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
  lint | typecheck) ;;
  *)
    echo "usage: agent-check.sh lint|typecheck" >&2
    exit 64
    ;;
esac

if [ -e .git ] || [ -L .git ]; then
  lock_path="$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_COMMON_DIR git rev-parse --git-path agent-check.lock)" || exit 126
else
  if [ -n "${XDG_CACHE_HOME:-}" ]; then
    lock_dir="$XDG_CACHE_HOME/game-data-api-agent-check"
  elif [ -n "${HOME:-}" ]; then
    lock_dir="$HOME/.cache/game-data-api-agent-check"
  else
    lock_dir="${TMPDIR:-/tmp}/game-data-api-agent-check-$(id -u)"
  fi
  mkdir -p "$lock_dir" || exit 126
  chmod 700 "$lock_dir" || exit 126
  if command -v sha256sum >/dev/null 2>&1; then
    lock_key="$(pwd -P | sha256sum | awk '{print $1}')" || exit 126
  else
    lock_key="$(pwd -P | cksum | awk '{print $1 "-" $2}')" || exit 126
  fi
  lock_path="$lock_dir/$lock_key.lock"
fi
[ -n "$lock_path" ] || exit 126
exec 9>>"$lock_path" || exit 126
flock 9 || exit 126

make deps 9>&- || exit 126
case "$1" in
  lint) make lint 9>&- ;;
  typecheck) make typecheck 9>&- ;;
esac
