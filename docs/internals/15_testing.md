# Testing

## What to test

"Assert what the code's users can observe, so that the test fails when that behavior breaks and keeps passing when only the internals change." ([pstack](https://github.com/backnotprop/pstack/blob/main/skills/principle-test-behavior-not-implementation/SKILL.md))

## Fakes

- Stripe never gets a real call: tests replace `stripeHttp.fetch` with an in-memory fake.
- Store reads use recorded fixtures under `test/fixtures` and `test/stores`.
