# Engineering Guidelines — Game Data API

## Production facts

> Ground truth for measuring, optimizing or changing infra in this repo. Read this before any climb, cost/perf work or deploy change. Each fact cites the file and line on `main` it comes from; `t3-prodfacts` (server, hourly + before every climb/codepass) fails when a cited snippet no longer matches. If you change a cited config, update the fact in the same PR.

- **Hosting/runtime:** one TypeScript Cloudflare Worker per environment (local, staging, production). [`wrangler.jsonc:4`] `"main": "src/index.ts"` [`wrangler.jsonc:46`] `"name": "game-data-api-staging"` [`wrangler.jsonc:84`] `"name": "game-data-api-production"`
- **Database:** Cloudflare D1 is the only SQL backend; each environment has its own database. [`wrangler.jsonc:52`] `"database_name": "game-data-api-staging"` [`wrangler.jsonc:90`] `"database_name": "game-data-api-production"` [`wrangler.jsonc`] !`hyperdrive`
- **Bindings:** R2 bucket DATA (raw-response cache, history, exports, IGDB image mirror), Queue REFRESH_QUEUE (producer and consumer on the same Worker; price refresh, seed, archive, catalog refresh and Global sampling jobs), Analytics Engine METERING (per-key usage). [`wrangler.jsonc:95`] `"bucket_name": "game-data-api-production-data"` [`wrangler.jsonc:98`] `"queue": "game-data-api-production-refresh"` [`wrangler.jsonc:104`] `"dataset": "game_data_api_production_metering"`
- **Rate limits and quotas:** one SQLite-backed Durable Object (AccountLimiter) per account holds the per-key minute window and the monthly quota; Workers spend leased units from memory, so the hot path does no D1 writes. [`wrangler.jsonc:108`] `"name": "LIMITER", "class_name": "AccountLimiter"` [`wrangler.jsonc:113`] `"new_sqlite_classes": ["AccountLimiter"]`
- **Auth lookup gate:** D1 lookups of uncached key ids are rate limited per client IP by a Workers rate-limit binding (50 per 10 s). [`wrangler.jsonc:117`] `"name": "AUTH_LIMITER", "namespace_id": "4103"`
- **IGDB images:** image requests require an unexpired signature before the edge cache lookup. Edge cache misses are rate limited per client IP (200 per 10 s in each Cloudflare location). A Durable Object per image rendition serializes fills of the R2 mirror for catalog images. [`src/images/route.ts:25`] `verifySignedImageUrl(c.env.IGDB_IMAGE_SIGNING_KEY` [`wrangler.jsonc:109`] `"name": "IMAGE_MIRROR", "class_name": "IgdbImageMirror"` [`wrangler.jsonc:118`] `"name": "IMAGE_LIMITER", "namespace_id": "4113"` [`migrations/0006_catalog_image_ids.sql:1`] `CREATE TABLE catalog_image_ids`
- **API keys:** production accepts only `gda_live_` keys; local and staging accept only `gda_test_` keys. [`wrangler.jsonc:86`] `"KEY_ENV": "live"`
- **Health:** /v1/health checks D1 and reports the deployed commit, catalog refresh state, IGDB dump probe status, and per store the last price check and success, the route canary with its ship gate (6 consecutive passing runs) and streak, and block back-off (times and states only). [`src/api.ts:308`] `"/v1/health"` [`src/api.ts:128`] `commit: c.env.BUILD_COMMIT,`
- **Observability:** Workers Logs with invocation logs and Workers Traces at 10% head sampling are on in every environment. [`wrangler.jsonc:10`] `"invocation_logs": true` [`wrangler.jsonc:11`] `"head_sampling_rate": 0.1`
- **Deploy path:** CI runs on every PR and on push to main; a main push applies D1 migrations and deploys staging with the commit SHA and checks live health and the gateway smoke. The production job of the same run then waits for approval in the `production` GitHub environment (required reviewer, main only) and runs only if that run deployed the same SHA to staging; approve it only after the release thread records the release gate (WORKING-MODEL §2 step 8 a–e) for that SHA. It applies production migrations, deploys and runs the same health and smoke checks. Worker secrets come only from the GitHub environment (`scripts/ci-deploy.sh`); never `wrangler secret put` by hand. [`.github/workflows/ci.yml:6`] `branches: [main]` [`.github/workflows/ci.yml:107`] `name: production` [`scripts/ci-deploy.sh:57`] `wrangler d1 migrations apply DB --env "$env_name" --remote` [`scripts/ci-deploy.sh:59`] `wrangler deploy --env "$env_name" --var "BUILD_COMMIT:$GITHUB_SHA"`
- **Environments:** staging (https://game-data-api-staging.5150.workers.dev) and production (https://game-data-api-production.5150.workers.dev) are on workers.dev; local keeps workers.dev off and preview URLs are off everywhere. [`wrangler.jsonc:47`] `"workers_dev": true` [`wrangler.jsonc:85`] `"workers_dev": true` [`wrangler.jsonc:6`] `"workers_dev": false` [`wrangler.jsonc:7`] `"preview_urls": false`
- **Costs:** one hourly cron (minute 7) queues due price and catalog refresh jobs and two half-hour Global sampling slots (the second delayed 30 min in the queue); Global sampling is capped at 90,000 Steam Web API calls a day (Valve allows 100,000), and `GET /v1/ranks/status` reports its calls and D1 rows written per day; spend comes from requests, D1 rows, R2 operations, queue messages and limiter Durable Object calls (one per lease refill, not per request). D1 price rows are written only when a price changes (`GET /v1/prices/status` reports calls and D1 rows written per day). [`wrangler.jsonc:14`] `"triggers": { "crons": ["7 * * * *"] },`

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
