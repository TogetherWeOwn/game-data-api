# Task names match every repo built from this blueprint (fmt, lint, typecheck, test, check,
# check-changed, staged), so CI and AGENTS.md commands do not depend on the language.
SHELL := bash
.DEFAULT_GOAL := check
TEST_ARGS ?=

# deps is what CI's setup-ci-deps action runs; setup also wires the git hooks.
.PHONY: deps setup fmt fmt-check lint typecheck test build check check-changed staged

deps:
	npm ci --no-audit --no-fund

setup:
	npm ci --no-audit --no-fund
	git config core.hooksPath .githooks

fmt:
	echo 'TODO(owner): no formatter is configured yet'

fmt-check:
	echo 'TODO(owner): no formatter is configured yet'

lint:
	npm run lint

typecheck:
	npm run typecheck

test:
	PYTHONPATH=.github/scripts python3 -B -m unittest discover -s .github/scripts/tests && rm -rf .wrangler/ci-d1 && npm run db:migrate:local -- --persist-to .wrangler/ci-d1 && node scripts/ci-d1-row-budget.mjs migrations --max 100000 && npm test -- $(TEST_ARGS)

build:
	npm run build:client && rm -rf dist/sdk && bash scripts/package-sdk.sh dist/sdk && node scripts/verify-sdk.mjs dist/sdk && bash scripts/check-bundle-size.sh

check: fmt-check lint typecheck test

check-changed:
	bash scripts/check-changed.sh

# What the pre-commit hook runs: fast checks only.
staged: fmt-check lint
