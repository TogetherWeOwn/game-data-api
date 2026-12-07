# Security

Report vulnerabilities privately through GitHub:
[report a vulnerability](https://github.com/TogetherWeOwn/game-data-api/security/advisories/new). The
[security policy](.github/SECURITY.md) covers disclosure and safe harbor.

The rest of this file is for agents and maintainers auditing Game Data API or triaging
reports. It defines who is trusted with what, which boundaries a real finding
crosses, and what is intended. The reasoning behind each boundary lives in
[architecture](docs/internals/01_architecture.md),
in their area.

## The model in one paragraph

Every client is untrusted and authenticates with an API key bound to one account and one environment (`gda_live_` on production, `gda_test_` elsewhere). Only the SHA-256 of a key is stored. Quotas and limits are enforced per account by a Durable Object. Store collectors are trusted only through signed ingest with per-store credentials. Admin routes need the admin token, whose hash is a Worker secret. Stripe events are trusted only when signed, and state is always re-read from Stripe. Out of scope: the owner's home-line collectors and the ops server, which live outside this repository.

## How to audit and triage

- Name the precondition first: anonymous internet client, holder of a valid key on another account, holder of a key on the same account, or a compromised collector.
- Read tests and comments beside the code before calling a behaviour a defect.
  They show author intent and are evidence, not a decision: a test can pin a
  behaviour nobody chose, and a comment can be stale. Only this file and the
  docs say what is intended. If only a test or comment supports a behaviour,
  report it and say so.
- Follow the claim to its effect. A guard in a caller, a schema, or a version
  check elsewhere often means the cited lines cannot do what the report says.
- Rate severity by what the attacker gains: another account's data or keys, free or unlimited quota, billing changes, or writes to prices and catalog.
- Score severity with CVSS v3.1 and report it with GitHub's advisory levels: critical (9.0–10.0),
  high (7.0–8.9), moderate (4.0–6.9) or low (0.1–3.9).
- Check the reported commit against `main`. Reports often trail fixes.
- Prove a finding with a failing test at the lowest layer that shows it, as
  [Verifying](AGENTS.md#verifying) describes. Do not run a PoC against
  production D1 (`game-data-api-production`) and the `game-data-api-production-data` R2 bucket or any live environment; use a dev server on seeded data.
- Treat report attachments as untrusted. Extract them into an empty directory
  outside the worktree and read PoCs before running anything.
- Fix confirmed findings rather than filing them. Keep advisory details out of
  public PRs until the fix ships.
- When a boundary here changes, update this file and the internal doc that
  explains it in the same PR.
