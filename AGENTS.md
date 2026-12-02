# Engineering Guidelines — Game Data API

## Production facts

> Ground truth for measuring, optimizing or changing infra in this repo. Read this before any climb, cost/perf work or deploy change. Each fact cites the file and line on `main` it comes from; `t3-prodfacts` (server, hourly + before every climb/codepass) fails when a cited snippet no longer matches. If you change a cited config, update the fact in the same PR.

- **Hosting/runtime:** one TypeScript Cloudflare Worker per environment (local, staging, production). [`wrangler.jsonc:4`] `"main": "src/index.ts"` [`wrangler.jsonc:28`] `"name": "game-data-api-staging"` [`wrangler.jsonc:49`] `"name": "game-data-api-production"`
- **Database:** Cloudflare D1 is the only SQL backend; each environment has its own database. [`wrangler.jsonc:34`] `"database_name": "game-data-api-staging"` [`wrangler.jsonc:52`] `"database_name": "game-data-api-production"` [`wrangler.jsonc`] !`hyperdrive`
- **Bindings:** R2 bucket DATA (raw-response cache, history, exports), Queue producer REFRESH_QUEUE (refresh jobs), Analytics Engine METERING (per-key usage). [`wrangler.jsonc:55`] `"bucket_name": "game-data-api-production-data"` [`wrangler.jsonc:58`] `"queue": "game-data-api-production-refresh"` [`wrangler.jsonc:61`] `"dataset": "game_data_api_production_metering"`
- **Health:** /v1/health checks D1 and reports the deployed commit. [`src/index.ts:35`] `"/v1/health"` [`src/index.ts:58`] `commit: env.BUILD_COMMIT,`
- **Observability:** Workers Logs with invocation logs and Workers Traces at 10% head sampling are on in every environment. [`wrangler.jsonc:10`] `"invocation_logs": true` [`wrangler.jsonc:11`] `"head_sampling_rate": 0.1`
- **Deploy path:** CI runs on every PR and on push to main; a main push applies D1 migrations and deploys staging with the commit SHA, then checks live health. Production has no deploy job yet; it goes through the release gate (§2 step 8) once added. [`.github/workflows/ci.yml:6`] `branches: [main]` [`.github/workflows/ci.yml:69`] `wrangler d1 migrations apply DB --env staging --remote` [`.github/workflows/ci.yml:70`] `wrangler deploy --env staging --var "BUILD_COMMIT:$GITHUB_SHA"`
- **Environments:** staging is on workers.dev; local and production keep workers.dev and preview URLs off. [`wrangler.jsonc:29`] `"workers_dev": true` [`wrangler.jsonc:6`] `"workers_dev": false` [`wrangler.jsonc:7`] `"preview_urls": false`
- **Costs:** no cron triggers, so the Worker costs nothing when idle; spend comes from requests, D1 rows, R2 operations and queue messages. [`wrangler.jsonc`] !`crons`

## What this project is
A standalone, sellable Game Data API run by TWO Gaming LLC: official-store prices and price history, an IGDB-backed game catalog with cross-store ID mappings, and Global popularity, rank and trend scores. Every client uses an API key on an account with a plan. TWO web (`two-web-next`) is an ordinary customer with its own internal account and key.

## Standalone rule
- Use only Game Data API resources, including separate staging and production Workers, D1 databases, R2 buckets, Queues and Analytics Engine datasets. Shared databases, private or backdoor endpoints, and cross-project code imports and bindings are prohibited.
- Community (TWO member) counts never enter this project.
- Never commit secrets, API keys, proxy addresses with credentials, or tokens. Keep deploy credentials in the corresponding CI environment.

## Runtime (cost floor first)
- TypeScript on Cloudflare Workers; D1 (catalog, offers, prices, accounts), R2 (raw-response cache, history archives, bulk exports), Queues (refresh jobs), Analytics Engine (per-key metering). Separate staging and production environments.
- Collectors that need a residential browser run on the ops server through the shared `page-read` tool (caller `game-data-api:<job>`) and post normalised offers to a signed ingest endpoint. Collectors never write to D1 directly.

## Data sources (owner rules, 2026-12-02)
1. Official public APIs, store JSON / search indexes, sitemaps and accepted affiliate feeds first.
2. Scrape only where no deterministic source exists, and only with Camoufox through the owner's home line via `page-read` (caller `game-data-api:<job>`). Paid scraping services, paid proxies, archives and cached copies are prohibited, including Wayback, archive.today, search caches and Common Crawl.
3. Banned: CheapShark, IsThereAnyDeal, keyshops, scraping gg.deals. Never sign in to a store.
- Resale limits per field: `/home/ubuntu/t3-handoff/progress/game-data-api.legal.md`. Design: `/home/ubuntu/t3-handoff/progress/game-data-api.pipeline.md`.

## Engineering discipline
- Follow `/home/ubuntu/t3-handoff/T3-WORKING-MODEL.md` for task execution, reviews and the release gate.
- Run typecheck, lint and focused unit tests locally before pushing. Deploy staging through CI after the merged commit passes verification, including the D1 migration check. Run production changes through the release gate in §2 step 8.
