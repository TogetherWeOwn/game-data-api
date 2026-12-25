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
  recorded=${recorded:+$recorded$'\n'}$1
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
existing_blobs=$(git config --get-all gda.setupHooksBlob || :)
local_known=$(git config --local --get-all gda.setupHooksKnownBlob || :)
all_known=$(git config --get-all gda.setupHooksKnownBlob || :)
known=$existing_blobs
if [[ -n $all_known ]]; then known=${known:+$known$'\n'}$all_known; fi
known=${known:+$known$'\n'}$written
record_blob() {
  if [[ -z $1 ]] || grep -qxF -- "$1" <<<"$local_known"; then return; fi
  git config --local --add gda.setupHooksKnownBlob "$1"
  local_known=${local_known:+$local_known$'\n'}$1
}
# Succeeds when the directory holds nothing except files that setup wrote and nobody changed.
is_ours() {
  local file blob
  [[ -d $1 && ! -L $1 ]] || return 1
  find "$1" -mindepth 1 -maxdepth 1 -print0 >"$stage/.list" || return 1
  while IFS= read -r -d '' file; do
    [[ -f $file && ! -L $file && ${file##*/} =~ ^[a-z0-9-]+$ ]] || return 1
    blob=$(sed "s/^name=${file##*/}\$/name=HOOK_NAME/" "$file" | git hash-object --stdin) || return 1
    grep -qxF -- "$blob" <<<"$known" || return 1
  done <"$stage/.list"
}
has_wt_config=false
if [[ $(git config --bool --get extensions.worktreeConfig 2>/dev/null || :) == true ]]; then
  has_wt_config=true
fi
scope=--local
if $has_wt_config && git config --includes --worktree --get core.hooksPath >/dev/null 2>&1; then scope=--worktree; fi
scope_paths=()
while IFS= read -r path; do
  scope_paths+=("$path")
done < <(git config --includes "$scope" --get-all core.hooksPath 2>/dev/null || :)
scope_last=
if ((${#scope_paths[@]} > 0)); then scope_last=${scope_paths[${#scope_paths[@]} - 1]}; fi
direct_last=$(git config --no-includes "$scope" --get core.hooksPath 2>/dev/null || :)
in_scope_paths() {
  local path
  ((${#scope_paths[@]} > 0)) || return 1
  for path in "${scope_paths[@]}"; do
    [[ $path == "$1" || ( -n $path && $path -ef $1 ) ]] && return 0
  done
  return 1
}
is_reusable_setup_path() {
  [[ -n $1 && ${1%/*} == "$common" && ( ${1##*/} == gda-setup-hooks || ${1##*/} =~ ^gda-setup-hooks-[0-9]+$ ) ]] &&
    grep -qxF -- "$1" <<<"$recorded" &&
    { [[ ! -e $1 && ! -L $1 ]] || is_ours "$1"; }
}
if is_reusable_setup_path "$scope_last"; then
  installed=$scope_last
elif [[ -n $direct_last && $direct_last != "$scope_last" ]] && is_reusable_setup_path "$direct_last"; then
  installed=$direct_last
else
  installed=$common/gda-setup-hooks
  suffix=0
  while { [[ -e $installed || -L $installed ]] && ! is_ours "$installed"; } || in_scope_paths "$installed"; do
    suffix=$((suffix + 1))
    installed=$common/gda-setup-hooks-$suffix
  done
fi

current_blobs=$(git config --get-all gda.setupHooksBlob || :)
while IFS= read -r blob; do
  record_blob "$blob"
  if [[ -n $blob ]] && ! grep -qxF -- "$blob" <<<"$known"; then known=${known:+$known$'\n'}$blob; fi
done <<<"$existing_blobs"$'\n'"$current_blobs"
record_blob "$written"
if [[ $(git config --local --get-all gda.setupHooksBlob || :) != "$written" ]]; then
  git config --local --replace-all gda.setupHooksBlob "$written"
fi
if $has_wt_config && git config --worktree --get-all gda.setupHooksBlob >/dev/null 2>&1; then
  git config --worktree --unset-all gda.setupHooksBlob
fi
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
dirs=("$common/hooks")
while IFS= read -r path; do
  if [[ -n $path ]] && { [[ $path -ef .githooks || $path -ef $installed ]] || grep -qxF -- "$path" <<<"$recorded"; }; then
    dirs+=("$path")
  else
    dirs=("$path")
  fi
done < <(git config --path --get-all core.hooksPath)
dirs+=("$active")
for dir in "${dirs[@]}"; do
  [[ -n $dir && -d $dir ]] || continue
  for hook in "$dir"/*; do
    if [[ -f $hook && -x $hook && ${hook##*/} =~ ^[a-z0-9-]+$ ]]; then publish "${hook##*/}"; fi
  done
done

# Record the path before Git uses it, so an interrupted setup never leaves a path that the next one cannot recognize.
record "$installed"
if [[ $scope_last != "$installed" && $direct_last != "$installed" ]]; then
  if [[ -n $scope_last ]] && grep -qxF -- "$scope_last" <<<"$recorded" && { [[ ! -e $scope_last && ! -L $scope_last ]] || is_ours "$scope_last"; }; then
    git config "$scope" --fixed-value --replace-all core.hooksPath "$installed" "$scope_last"
  else
    git config "$scope" --add core.hooksPath "$installed"
  fi
fi
final_active=$(git rev-parse --git-path hooks)
if [[ $final_active != "$installed" ]]; then
  final_recorded=$(git config --get-all gda.setupHooksPath || :)
  final_blobs=$(git config --get-all gda.setupHooksBlob || :)
  final_known=$(git config --get-all gda.setupHooksKnownBlob || :)
  if [[ -n $final_blobs ]]; then known=${known:+$known$'\n'}$final_blobs; fi
  if [[ -n $final_known ]]; then known=${known:+$known$'\n'}$final_known; fi
  if [[ -n $final_active && ${final_active%/*} == "$common" && ( ${final_active##*/} == gda-setup-hooks || ${final_active##*/} =~ ^gda-setup-hooks-[0-9]+$ ) ]] &&
    grep -qxF -- "$final_active" <<<"$final_recorded" &&
    is_ours "$final_active"; then
    exit 0
  fi
  active_scope=$(git config --show-scope --get core.hooksPath 2>/dev/null || :)
  active_scope=${active_scope%%$'\t'*}
  if [[ $active_scope == local || $active_scope == worktree ]]; then
    direct_after=$(git config --no-includes "--$active_scope" --get core.hooksPath 2>/dev/null || :)
    included_after=$(git config --includes "--$active_scope" --get core.hooksPath 2>/dev/null || :)
    if [[ $direct_after != "$included_after" ]]; then
      echo "The staged check is not installed, because an included $active_scope config shadows core.hooksPath." >&2
      exit 1
    fi
    exit 0
  fi
  echo "The staged check is not installed, because the environment sets core.hooksPath." >&2
fi
