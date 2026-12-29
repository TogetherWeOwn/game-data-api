# Architecture

Game Data API is a standalone, sellable API run by TWO Gaming LLC: official-store prices and price history, an IGDB-backed game catalog with cross-store ID mappings, and Global popularity, rank and trend scores. Every client uses an API key on an account with a plan. TWO web (`two-web-next`) is an ordinary customer with its own internal account and key.

## Standalone rule

- Use only Game Data API resources: separate staging and production Workers, D1 databases, R2 buckets, Queues and Analytics Engine datasets. Shared databases, private or backdoor endpoints, and cross-project code imports and bindings are prohibited.
- Community (TWO member) counts never enter this project.
- Never commit secrets, API keys, proxy addresses with credentials, or tokens. Deploy credentials live in the matching GitHub environment.

## Runtime

- One TypeScript Cloudflare Worker per environment (local, staging, production), configured in [`wrangler.jsonc`](../../wrangler.jsonc). The top-level Wrangler config is for local development; staging and production each pin their own D1, R2, Queue, Analytics Engine and Durable Object bindings.
- D1 is the only SQL backend (catalog, offers, prices, accounts). R2 holds the raw-response cache, history archives, bulk exports, the IGDB image mirror and versioned SDK files. Queues carry refresh jobs and signed webhook deliveries. Analytics Engine meters per-key usage.
- Key lookups and paid news reads use the D1 primary (`withSession("first-primary")`); keyed `/v1` data routes use a new D1 session per request so read replicas can serve them.
- Per-account limits and the monthly quota live in one SQLite-backed Durable Object per account (`AccountLimiter`). Workers spend leased units from memory and never write quota accounting to D1.
- Workers restrict global fetch to public destinations (`global_fetch_strictly_public`). Webhook receivers prove ownership before delivery.
- API keys are environment bound: production accepts only `gda_live_` keys; local and staging accept only `gda_test_` keys. Staging is Stripe test mode only, production live mode only.

## Data sources (owner rules, 2026-12-02)

1. Official public APIs, store JSON and search indexes, sitemaps and accepted affiliate feeds come first.
2. Scrape only where no deterministic source exists, and only with Camoufox through the owner's home line via the shared `page-read` tool (caller `game-data-api:<job>`). Paid scraping services, paid proxies, archives and cached copies are prohibited, including Wayback, archive.today, search caches and Common Crawl. Before each read, the collectors resolve the host and refuse it when any address is private, loopback, link-local or a metadata address (`scripts/public-host.mjs`). After the read, they refuse a page that ended off the store's hosts. The redirects and subresources in between are requests of `page-read`'s browser, which only `page-read` can refuse.
3. Banned: CheapShark, IsThereAnyDeal, keyshops, scraping gg.deals. Never sign in to a store.

Collectors that need a residential browser run on the ops server and post normalised offers to the signed ingest endpoint. Collectors never write to D1 directly.

## Feature switches

New paid or risky paths ship behind a deploy variable that defaults to `off` in [`scripts/ci-deploy.sh`](../../scripts/ci-deploy.sh). They are switched on through the GitHub environment and the next production deploy, never by hand on the Worker.

## Store and product references

- [Official-store registry](../stores.md)
- [Official product relationships](../product-relationships.md)
- [Store availability and release dates](../availability.md)
- [Cost and performance](../cost-performance.md)
