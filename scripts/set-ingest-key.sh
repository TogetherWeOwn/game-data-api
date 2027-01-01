#!/usr/bin/env bash
set -euo pipefail

store="${1:?store id, e.g. macgamestore}"
env_name="${2:?staging or production}"
env_file="${3:?collector env file}"
[[ "$store" =~ ^[a-z0-9]+$ || "$store" == age-ratings || "$store" == steam-sale-calendar ]] || { echo "bad store id: $store" >&2; exit 1; }
[[ "$env_name" == staging || "$env_name" == production ]] || { echo "bad environment: $env_name" >&2; exit 1; }
[[ -f "$env_file" ]] || { echo "no such env file: $env_file" >&2; exit 1; }

{ set +x; } 2>/dev/null
umask 077
# One lock for every env file: two files can hold the same GitHub secret's key.
exec 9>"$HOME/.gda-set-ingest-key.lock"
flock -n 9 || { echo "another key change is running" >&2; exit 1; }
upper="$(tr '[:lower:]' '[:upper:]' <<<"$store")"
upper="${upper//-/_}"
key="$(openssl rand -hex 32)"

# Not cp -p: the backup holds keys, so it is private whatever the mode of the env file.
cp -- "$env_file" "$env_file.bak-$(date +%s)-pre-$store-key"
tmp="$(mktemp "$env_file.XXXXXX")"
trap 'rm -f -- "$tmp"' EXIT
grep -v "^GDA_INGEST_KEY_$upper=" "$env_file" > "$tmp" || true
printf 'GDA_INGEST_KEY_%s=%s\n' "$upper" "$key" >> "$tmp"
# Ctrl-C or a hangup must not stop between GitHub and the env file, which would leave two keys.
trap '' HUP INT TERM
if ! printf '%s' "$key" | timeout -k 5 60 gh secret set "INGEST_KEY_$upper" --repo TogetherWeOwn/game-data-api --env "$env_name"; then
  echo "GitHub did not confirm the key; $env_file still has the old one. Run this again before the next $env_name deploy" >&2
  exit 1
fi
mv -- "$tmp" "$env_file"
echo "INGEST_KEY_$upper set in GitHub environment $env_name and $env_file; deploy $env_name to apply"
