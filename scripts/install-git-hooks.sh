#!/usr/bin/env bash
# Adds the staged check to the hooks that Git already runs here. Writes only to this clone's Git directory.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

installed=$(git rev-parse --path-format=absolute --git-common-dir)/gda-setup-hooks
active=$(git rev-parse --git-path hooks)
if [[ $active != "$installed" && -x $active/pre-commit ]] && grep -q 'scripts/git-hooks/' "$active/pre-commit"; then
  exit 0
fi

mkdir -p "$installed"
# Move complete files into place, because other worktrees can run setup or a hook at the same time.
stage=$(mktemp -d "$installed/stage.XXXXXX")
trap 'rm -rf "$stage"' EXIT
publish() {
  cp scripts/git-hooks/dispatch "$stage/$1"
  chmod +x "$stage/$1"
  mv -f "$stage/$1" "$installed/$1"
}
# Install the usual names even when no such hook exists yet, so a hook added later still runs.
for name in applypatch-msg pre-applypatch post-applypatch pre-commit pre-merge-commit prepare-commit-msg \
  commit-msg post-commit pre-rebase post-checkout post-merge post-rewrite pre-push pre-auto-gc; do
  publish "$name"
done
for hook in "$active"/*; do
  if [[ -f $hook && -x $hook && $hook != *.sample ]]; then publish "${hook##*/}"; fi
done

if [[ $active != "$installed" ]]; then
  # A value in the worktree's own config overrides the clone's config.
  scope=--local
  if [[ $(git config --show-scope --get core.hooksPath) == worktree* ]]; then scope=--worktree; fi
  # Add a value instead of replacing one, so dispatch can still find the previous path.
  git config "$scope" --replace-all core.hooksPath "$installed" '^\.githooks$|/gda-setup-hooks$'
fi
if [[ $(git rev-parse --git-path hooks) != "$installed" ]]; then
  echo "The staged check is not installed, because the environment sets core.hooksPath." >&2
fi
