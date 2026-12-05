#!/bin/sh
set -eu

[ -z "${CI:-}" ] || exit 0
prefix=$(git rev-parse --show-prefix 2>/dev/null) || exit 0
[ -z "$prefix" ] || exit 0

git_dir=$(git rev-parse --path-format=absolute --git-common-dir)
installed="$git_dir/gda-hooks"
previous=$(git config --path --get core.hooksPath || :)
case "$previous" in
  "$installed") previous=$(cat "$installed/previous-hooks") ;;
  ""|scripts/git-hooks) previous="$git_dir/hooks" ;;
esac

mkdir -p "$installed"
# Publish complete files so concurrent worktree installs never expose partial hooks.
stage=$(mktemp -d "$installed/install.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
printf '%s\n' "$previous" > "$stage/previous-hooks"
mv "$stage/previous-hooks" "$installed/previous-hooks"
cp scripts/prepush.sh "$stage/prepush.sh"
mv "$stage/prepush.sh" "$installed/prepush.sh"
for hook in "$previous"/* scripts/git-hooks/pre-commit scripts/git-hooks/pre-push; do
  if [ ! -f "$hook" ] || [ ! -x "$hook" ]; then continue; fi
  case "$hook" in *.sample) continue ;; esac
  name=${hook##*/}
  cp scripts/git-hooks/dispatch "$stage/$name"
  chmod +x "$stage/$name"
  mv "$stage/$name" "$installed/$name"
done

# Linked worktrees share this setting.
if [ "$(git config --local --get core.hooksPath || :)" != "$installed" ]; then
  git config --local core.hooksPath "$installed"
fi
