#!/usr/bin/env bash
# Runs the tests a change reaches with every clock 400 days ahead: Node, the Worker and D1.
# A test tied to a real date passes until that date, then fails every pull request (#279, #344).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

base=${1:-HEAD^1}
files=$(git diff --name-only --diff-filter=d "$base" -- src test)
if [ -z "$files" ]; then
  echo "test-later: no source or test changed against $base"
  exit 0
fi
mapfile -t changed <<<"$files"

lib=$(mktemp --suffix=.so)
trap 'rm -f "$lib"' EXIT
cc -shared -fPIC -o "$lib" scripts/clock-ahead.c
if [ "$(LD_PRELOAD="$lib" date +%Y)" -le "$(date +%Y)" ]; then
  echo "::error::scripts/clock-ahead.c did not move the clock" >&2
  exit 1
fi

if ! LD_PRELOAD="$lib" npx --no-install vitest related --run --passWithNoTests "${changed[@]}"; then
  echo '::error::These tests fail 400 days from now. If the Test job passes, they depend on the date. Pin it with vi.useFakeTimers({ toFake: ["Date"], now }) and onTestFinished(() => void vi.useRealTimers()). SQL that reads unixepoch() keeps the real date: build those rows from Date.now().' >&2
  exit 1
fi
