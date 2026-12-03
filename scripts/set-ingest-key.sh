#!/usr/bin/env bash
# Sets a home-line store's collector ingest key from ONE generated value in both places that must
# agree: the GitHub environment secret the deploy hands the Worker (INGEST_KEY_<STORE>) and the
# collector's env file on the ops server (GDA_INGEST_KEY_<STORE>). Setting the two by hand let
# them drift (MacGameStore's collector got ingest_401_bad_signature on every run, 2026-12-03).
#
#   scripts/set-ingest-key.sh <store> <staging|production> <collector env file>
#
# The Worker sees the new key on that environment's next CI deploy; the collector fails with
# ingest_401_bad_signature until then. The env file is backed up first (<file>.bak-<epoch>-pre-<store>-key).
set -euo pipefail

store="${1:?store id, e.g. macgamestore}"
env_name="${2:?staging or production}"
env_file="${3:?collector env file}"
[[ "$store" =~ ^[a-z0-9]+$ ]] || { echo "bad store id: $store" >&2; exit 1; }
[[ "$env_name" == staging || "$env_name" == production ]] || { echo "bad environment: $env_name" >&2; exit 1; }
[[ -f "$env_file" ]] || { echo "no such env file: $env_file" >&2; exit 1; }

upper="$(tr '[:lower:]' '[:upper:]' <<<"$store")"
umask 077
key="$(openssl rand -hex 32)"

# GitHub first: if it fails, the collector keeps the key the Worker has now.
printf '%s' "$key" | gh secret set "INGEST_KEY_$upper" --env "$env_name"

cp -p -- "$env_file" "$env_file.bak-$(date +%s)-pre-$store-key"
tmp="$(mktemp "$env_file.XXXXXX")"
trap 'rm -f -- "$tmp"' EXIT
grep -v "^GDA_INGEST_KEY_$upper=" "$env_file" > "$tmp" || true
printf 'GDA_INGEST_KEY_%s=%s\n' "$upper" "$key" >> "$tmp"
mv -- "$tmp" "$env_file"
trap - EXIT
echo "INGEST_KEY_$upper set in GitHub environment $env_name and $env_file; deploy $env_name to apply"
