# Testing

## What to test

Worker behaviour is tested with Vitest inside the Cloudflare Workers pool (`@cloudflare/vitest-plugin`) against a freshly migrated local D1. Ops scripts are tested with `node --test` (`scripts/*.node.mjs`), and the test-site helpers with Python `unittest` (`.github/scripts/tests/`).

Keep a test when it pins billing, auth, quota or key behaviour, a migration, a data-source rule, a cost budget (D1 rows, Steam Web API calls, Workers AI calls), or a deploy and rollback safety check. Do not keep tests that restate a constant or a response shape the OpenAPI contract already checks.

## Fakes

- Stripe never gets a real call: tests replace `stripeHttp.fetch` with an in-memory fake.
- Store reads use recorded fixtures under `test/fixtures` and `test/stores`.
- Opening-day replays are opt-in through environment variables in `vitest.config.ts`.
