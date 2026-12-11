#!/usr/bin/env bash
set -euo pipefail

store="${1:?store id, e.g. macgamestore}"
env_name="${2:?staging or production}"
env_file="${3:?collector env file}"
[[ "$store" =~ ^[a-z0-9]+$ || "$store" == age-ratings || "$store" == steam-sale-calendar ]] || { echo "bad store id: $store" >&2; exit 1; }
[[ "$env_name" == staging || "$env_name" == production ]] || { echo "bad environment: $env_name" >&2; exit 1; }
[[ -f "$env_file" ]] || { echo "no such env file: $env_file" >&2; exit 1; }

{ set +x; } 2>/dev/null
exec 9>"$env_file.lock"
flock -n 9 || { echo "another key change for $env_file is running" >&2; exit 1; }
upper="$(tr '[:lower:]' '[:upper:]' <<<"$store")"
upper="${upper//-/_}"
umask 077
key="$(openssl rand -hex 32)"

backup="$env_file.bak-$(date +%s)-pre-$store-key"
cp -p -- "$env_file" "$backup"
tmp="$(mktemp "$env_file.XXXXXX")"
trap 'rm -f -- "$tmp"' EXIT
grep -v "^GDA_INGEST_KEY_$upper=" "$env_file" > "$tmp" || true
printf 'GDA_INGEST_KEY_%s=%s\n' "$upper" "$key" >> "$tmp"
mv -- "$tmp" "$env_file"
if ! printf '%s' "$key" | gh secret set "INGEST_KEY_$upper" --env "$env_name"; then
  cp -p -- "$backup" "$env_file"
  echo "GitHub refused the key; $env_file restored from $backup" >&2
  exit 1
fi
echo "INGEST_KEY_$upper set in GitHub environment $env_name and $env_file; deploy $env_name to apply"
