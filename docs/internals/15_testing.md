# Testing

## What to test

Keep a test when it pins billing, auth, quota or key behaviour, a migration, a data-source rule, a cost budget (D1 rows, Steam Web API calls, Workers AI calls), or a deploy and rollback safety check. Do not keep tests that restate a constant or a response shape the OpenAPI contract already checks.

## Fakes

- Stripe never gets a real call: tests replace `stripeHttp.fetch` with an in-memory fake.
- Store reads use recorded fixtures under `test/fixtures` and `test/stores`.
