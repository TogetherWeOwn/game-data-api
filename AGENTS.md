# Engineering Guidelines — Game Data API

## What this project is
A standalone, sellable Game Data API run by TWO Gaming LLC: official-store prices and price history, an IGDB-backed game catalog with cross-store ID mappings, and Global popularity, rank and trend scores. Every client uses an API key on an account with a plan. TWO web (`two-web-next`) is an ordinary customer with its own internal account and key.

## Standalone rule
- No shared database, no private or backdoor endpoint, no cross-project code imports or bindings to other projects' Workers, D1, R2 or KV.
- Community (TWO member) counts never enter this project.
- Never commit secrets, keys, proxy addresses with credentials, or tokens.

## Runtime (cost floor first)
- TypeScript on Cloudflare Workers; D1 (catalog, offers, prices, accounts), R2 (raw-response cache, history archives, bulk exports), Queues (refresh jobs), Analytics Engine (per-key metering). Separate staging and production environments.
- Collectors that need a residential browser run on the ops server through the shared `page-read` tool (caller `game-data-api:<job>`) and post normalised offers to a signed ingest endpoint. Collectors never write to D1 directly.

## Data sources (owner rules, 2026-12-02)
1. Official public APIs, store JSON / search indexes, sitemaps and accepted affiliate feeds first.
2. Scrape only where no deterministic source exists, and only with Camoufox through the owner's home line (`page-read`). No paid scraping services. No archives or cached copies (Wayback, archive.today, search caches, Common Crawl) ever.
3. Banned: CheapShark, IsThereAnyDeal, keyshops, scraping gg.deals. Never sign in to a store.
- Resale limits per field: `/home/ubuntu/t3-handoff/progress/game-data-api.legal.md`. Design: `/home/ubuntu/t3-handoff/progress/game-data-api.pipeline.md`.

## Engineering discipline
- Follow `/home/ubuntu/t3-handoff/T3-WORKING-MODEL.md` for task execution, reviews and the release gate.
- Run typecheck, lint and unit tests locally before pushing.
