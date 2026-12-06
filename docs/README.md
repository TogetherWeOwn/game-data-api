# Game Data API docs

## Using the API

- [User guide: keys, prices, webhooks, catalog, images, ranks and exports](./README.md)
- [TypeScript client](../../packages/client/README.md)

## Data references

- [Official-store registry](../stores.md)
- [Store availability and release dates](../availability.md)
- [Official product relationships](../product-relationships.md)
- [System requirements](../system-requirements.md)
- [US subscription memberships](../subscriptions.md)
- [Board age ratings](../board-ratings.md)
- [Paid official update history](../news-paid-read.md)
- [Official news webhooks](../news-webhooks.md)
- [Official publisher news coverage](../publisher-news-coverage.md)

---

## Working on Game Data API

Start with the [development runbook](./operations/00_development.md),
[contribution policy](../CONTRIBUTING.md), and [trademark policy](../TRADEMARK.md).

Internal docs preserve architectural decisions, trust boundaries, conventions, and cross-cutting
traps that the source alone does not explain. Most code changes do not need an internal
documentation update. Follow the [documentation rules](../AGENTS.md#documentation) before adding
anything.

### Internals (in reading order)

- [00 · Glossary](./internals/00_glossary.md)
- [01 · Architecture](./internals/01_architecture.md)
- [15 · Testing](./internals/15_testing.md)
- [17 · Scripts](./internals/17_scripts.md)
- [Cost and performance](./cost-performance.md)
- [Worker observability](./worker-observability.md)

### Runbooks

- [00 · Development and local builds](./operations/00_development.md)
- [03 · Release](./operations/03_release.md)
- [10 · Deployments, rollback and test sites](./operations/10_deployments.md)
- [Fast rollback](./fast-rollback.md)
- [Worker alerts](./worker-alerts.md)
- [Billing reconciliation](./billing-reconciliation.md)
- [Weekly operator scorecard](./operator-scorecard.md)
- [Publisher news takedowns](./news-takedowns.md)
- [Steam news canary](./steam-news-canary.md)
- [Winter Sale opening runbook](./winter-sale-opening-runbook.md)
- [Winter Sale smoke](./winter-sale-smoke.md)
- [Winter Sale route outcomes](./winter-sale-route-outcomes.md)
- [Go to market](./go-to-market.md), [listing checklist](./listing-submission-checklist.md), [MCP registry listings](./mcp-registry-listings.md)
