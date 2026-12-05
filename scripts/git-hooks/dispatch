#!/bin/sh
# Git runs hooks from the active worktree, so its scripts supply the checks.
set -eu
name=${0##*/}
previous=$(cat "${0%/*}/previous-hooks")
repo_hook="scripts/git-hooks/$name"

if [ "$name" = pre-push ]; then
  # Both hooks need the entire ref list. Check it before Git LFS uploads objects.
  refs=$(mktemp)
  trap 'rm -f -- "$refs"' EXIT
  cat > "$refs"
  if [ -x "$repo_hook" ]; then
    "$repo_hook" "$@" < "$refs"
  else
    # Older branches in linked worktrees may not have the hook yet.
    bash "${0%/*}/prepush.sh" "$@" < "$refs"
  fi
  if [ -x "$previous/$name" ]; then
    "$previous/$name" "$@" < "$refs"
  fi
else
  if [ -x "$previous/$name" ]; then
    "$previous/$name" "$@"
  fi
  if [ "$name" = pre-commit ] && [ -x "$repo_hook" ]; then
    exec "$repo_hook" "$@"
  fi
fi
