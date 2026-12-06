---
title: Project Conventions
model: gpt-6-1-sol
reasoning: low
input: incremental
tools:
  - browse_code
  - modify_pr
include:
  - "src/**"
  - "scripts/**"
  - "migrations/**"
exclude:
  - "test/**"
  - "**/*.test.ts"
  - "**/*.node.mjs"
requires:
  - Check
maxBudgetPerRun: 5
maxBudgetPerPR: 25
conclusion: neutral
showToolCalls: true
---

# Project conventions review

- No shared databases, backdoor endpoints, or imports and bindings from other TWO projects.
- No new data source outside the owner rules in docs/internals/01_architecture.md (no CheapShark, IsThereAnyDeal, keyshops, gg.deals scraping, archives, paid proxies or store sign-ins).
- Worker secrets are read from the Worker environment only; nothing calls `wrangler secret put`.
- A new paid or risky path ships behind a deploy switch that defaults to `off` in `scripts/ci-deploy.sh`.
- Key lookups and paid news reads use the D1 primary.
- Production accepts only `gda_live_` keys and live Stripe objects; staging and local only `gda_test_` keys and test objects.
