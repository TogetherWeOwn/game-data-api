SHELL := bash
.DEFAULT_GOAL := check
TEST_ARGS ?=

.PHONY: deps setup fmt fmt-check lint typecheck test build check check-changed staged

deps:
	npm ci --no-audit --no-fund

setup:
	npm ci --no-audit --no-fund
	git config --get core.hooksPath >/dev/null || git config core.hooksPath .githooks

fmt:
	bash scripts/fmt-changed.sh

fmt-check:
	bash scripts/fmt-changed.sh --check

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

staged:
	bash .githooks/pre-commit
