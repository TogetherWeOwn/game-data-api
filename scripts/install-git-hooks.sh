#!/usr/bin/env bash
# Adds the staged check to the hooks that Git already runs in this clone.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

installed=$(git rev-parse --path-format=absolute --git-common-dir)/gda-setup-hooks
active=$(git rev-parse --git-path hooks)
# The dispatcher from #231, which already runs the staged check.
retired=8c3a9d54ed489747a68988719ef6bc21b67e5c9e
if [[ -f $active/pre-commit && -x $active/pre-commit && $(git hash-object --no-filters "$active/pre-commit") == "$retired" ]]; then
  exit 0
fi

mkdir -p "$installed"
# Other worktrees can run a hook during setup, so move complete files into place.
stage=$(mktemp -d "$installed/stage.XXXXXX")
trap 'rm -rf "$stage"' EXIT
publish() {
  cp scripts/git-hooks/dispatch "$stage/$1"
  chmod +x "$stage/$1"
  mv -f "$stage/$1" "$installed/$1"
}
# These names also cover hooks added after setup.
for name in applypatch-msg pre-applypatch post-applypatch pre-commit pre-merge-commit prepare-commit-msg \
  commit-msg post-commit pre-rebase post-checkout post-merge post-rewrite pre-push pre-auto-gc; do
  publish "$name"
done
for hook in "$active"/*; do
  if [[ -f $hook && -x $hook && $hook != *.sample ]]; then publish "${hook##*/}"; fi
done

scope=--local
if [[ $(git config --show-scope --get core.hooksPath) == worktree* ]]; then scope=--worktree; fi
recorded=$(git config --get gda.setupHooksPath || :)
if [[ $active != "$installed" ]]; then
  # Replace only a value that setup wrote, or add one. The dispatcher still needs any other value.
  old=$installed
  if [[ $active == .githooks || $active == "$recorded" ]]; then old=$active; fi
  git config "$scope" --fixed-value --replace-all core.hooksPath "$installed" "$old"
fi
if [[ $recorded != "$installed" ]]; then git config "$scope" gda.setupHooksPath "$installed"; fi
if [[ $(git rev-parse --git-path hooks) != "$installed" ]]; then
  echo "The staged check is not installed, because the environment sets core.hooksPath." >&2
fi
