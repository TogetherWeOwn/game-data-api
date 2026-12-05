#!/usr/bin/env bash
# Kept for the existing ops cron: the Battle.net production collector is the generic home-line runner.
exec "$(dirname -- "${BASH_SOURCE[0]}")/run-home-line-production.sh" battlenet "$@"
