#!/usr/bin/env bash
# Adds the staged check to the hooks that Git already runs in this clone.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

common=$(git rev-parse --path-format=absolute --git-common-dir)
# Every path that setup has used. The directories move with the clone, but these values and core.hooksPath do not.
recorded=$(git config --get-all gda.setupHooksPath || :)
record() {
  if grep -qxF -- "$1" <<<"$recorded"; then return; fi
  git config --local --add gda.setupHooksPath "$1"
  recorded+=$'\n'$1
}
while IFS=$'\t' read -r scope path; do
  moved=$common/${path##*/}
  if [[ $path != "$moved" && -d $moved && $scope =~ ^(local|worktree)$ ]] && grep -qxF -- "$path" <<<"$recorded"; then
    record "$moved"
    git config "--$scope" --fixed-value --replace-all core.hooksPath "$moved" "$path"
  fi
done < <(git config --show-scope --get-all core.hooksPath)

active=$(git rev-parse --git-path hooks)
# The dispatcher from #231, which already runs the staged check.
retired=8c3a9d54ed489747a68988719ef6bc21b67e5c9e
if [[ -f $active/pre-commit && -x $active/pre-commit && $(git hash-object --no-filters "$active/pre-commit") == "$retired" ]]; then
  exit 0
fi

stage=$(mktemp -d "$common/gda-stage.XXXXXX")
trap 'rm -rf "$stage"' EXIT
written=$(git hash-object --no-filters scripts/git-hooks/dispatch)
known=$(git config --get-all gda.setupHooksBlob || :)$'\n'$written
# Succeeds when the directory holds nothing except files that setup wrote and nobody changed.
is_ours() {
  local file blob
  [[ -d $1 && ! -L $1 ]] || return 1
  find "$1" -mindepth 1 -maxdepth 1 -print0 >"$stage/.list" || return 1
  while IFS= read -r -d '' file; do
    [[ -f $file && ! -L $file ]] || return 1
    blob=$(sed "s/^name=${file##*/}\$/name=HOOK_NAME/" "$file" | git hash-object --stdin) || return 1
    grep -qxF -- "$blob" <<<"$known" || return 1
  done <"$stage/.list"
}
installed=$common/gda-setup-hooks
suffix=0
while [[ -e $installed || -L $installed ]] && ! is_ours "$installed"; do
  suffix=$((suffix + 1))
  installed=$common/gda-setup-hooks-$suffix
done

mkdir -p "$installed"
# Other worktrees can run a hook during setup, so move complete files into place.
publish() {
  sed "s/^name=HOOK_NAME\$/name=$1/" scripts/git-hooks/dispatch >"$stage/$1"
  chmod +x "$stage/$1"
  mv -f "$stage/$1" "$installed/$1"
}
# These names also cover hooks added after setup. For any other name, setup must run again.
for name in applypatch-msg pre-applypatch post-applypatch pre-commit pre-merge-commit prepare-commit-msg \
  commit-msg post-commit pre-rebase post-checkout post-merge post-rewrite pre-push pre-auto-gc \
  reference-transaction sendemail-validate; do
  publish "$name"
done
previous=$common/hooks
while IFS= read -r path; do
  if ! grep -qxF -- "$path" <<<"$recorded"; then previous=$path; fi
done < <(git config --path --get-all core.hooksPath)
for hook in "$active"/* "$previous"/*; do
  if [[ -f $hook && -x $hook && ${hook##*/} =~ ^[a-z0-9-]+$ ]]; then publish "${hook##*/}"; fi
done

# Record the path before Git uses it, so an interrupted setup never leaves a path that the next one cannot recognize.
record "$installed"
scope=--local
if [[ $(git config --show-scope --get core.hooksPath) == worktree* ]]; then scope=--worktree; fi
if [[ $active != "$installed" ]]; then
  # Replace only a value that setup wrote, because the dispatcher needs any other.
  old=$installed
  if grep -qxF -- "$active" <<<"$recorded" && { [[ ! -e $active ]] || is_ours "$active"; }; then old=$active; fi
  git config "$scope" --fixed-value --replace-all core.hooksPath "$installed" "$old"
fi
if [[ $(git config --get gda.setupHooksBlob) != "$written" ]]; then git config "$scope" gda.setupHooksBlob "$written"; fi
if [[ $(git rev-parse --git-path hooks) != "$installed" ]]; then
  echo "The staged check is not installed, because the environment sets core.hooksPath." >&2
fi
