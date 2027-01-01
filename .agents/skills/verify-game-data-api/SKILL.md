---
name: verify-game-data-api
description: Verify Game Data API customer workflows over HTTP on a disposable local Worker. Use for catalog mappings, regional prices, store offers, price alerts, plan access, quota, and Global ranks.
---

# Verify Game Data API

Read the [feature map](features/README.md) first. These checks cover the keyed HTTP API. Verify browser, SDK, and MCP changes separately. Use [test-app](../test-app/SKILL.md) for interactive signup and SDK builds.

## Launch

Run from the repository root with Node 24, Bash, curl, and jq. Use the installed dependencies or run `npm ci` in a fresh checkout.

```sh
verify=.agents/skills/verify-game-data-api/scripts/verify.mjs
env -i PATH="$PATH" "$verify" doctor
```

Each command starts the checkout's Worker on its own loopback port with Wrangler. It migrates empty local D1 and loads the [catalog and price fixture](../../../test/fixtures/catalog/release-availability.sql) and [Global seed](../../../.github/scripts/test-site-global-trends.mjs). Only the generated Free and Starter keys and random collector secrets reach the Worker. No cloud account, mail, or collectors are needed.

Wait for `Ready: Game Data API`. Concurrent runs have separate storage and proof directories.

## Doctor

If a check fails, rerun `env -i PATH="$PATH" "$verify" doctor` first. Every drive repeats the same read-only probes on its own instance. The [smoke check](../../../.github/scripts/test-site-smoke.sh) verifies the revision, D1, OpenAPI, and rejection of requests missing a key or image signature. Billing must be off. Each `GET /v1/usage` must show the expected plan with zero usage and reservations.

## Drive

```sh
env -i PATH="$PATH" "$verify" all
```

For one workflow, replace `all` with the argument in its feature file. Check every listed entry point. If a fixture is incomplete, report the failed path and missing precondition. Keep the expected result.

## Evidence

Save the exit code and the printed `Proof` path. Inspect that run's `requests.jsonl` after exit with `jq .`. Each row records the method, path, plan when keyed, status, request ID, and response. The helper removes collector tickets. Report health, the relevant requests, and their outcomes. Include the usage reads before and after the availability check.

Prove changes through customer requests and an independent read of their effects. Keep direct database writes confined to setup. Mock only external services at their existing boundaries. Exclude keys and signed URLs from proof.

For an offline proof on Linux, run the drive with only loopback available and inspect the resulting files.

```sh
unshare -Urn sh -ec 'ip link set lo up; ip -brief address; exec env -i PATH="$PATH" "$1" all' sh "$verify"
```

## Cleanup

The helper closes Wrangler and removes its `work` directory on success or failure. Check that the printed `.logs/verify-game-data-api-*/requests.jsonl` still contains the responses and that its sibling `work` is gone. After a forced interruption, remove only that run's leftover `work` once the process exits. Never kill by name or remove the proof directory.

## Helpers

[verify.mjs](scripts/verify.mjs) prints `Passed` after teardown. It accepts a workflow name and always uses the port Wrangler assigned. Keep `env -i` in the commands to exclude shell credentials and proxy settings.
