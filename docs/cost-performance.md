# Cost and performance

Standing cost, performance and customer-experience loop for the Game Data API. Each pass records
what was measured, what changed (with before and after numbers) and the next candidates. Read
`AGENTS.md` → Production facts first.

## How to measure

- **Workers, D1, R2, Queues, Durable Objects:** the Cloudflare GraphQL Analytics API with the
  read-only analytics tokens (`cf-game-data-api-{staging,production}-analytics-ro.env` in
  secure-drop). Datasets: `workersInvocationsAdaptive` (split by `eventType`: fetch, queue, cron),
  `d1AnalyticsAdaptiveGroups` (per database, per hour), `d1QueriesAdaptiveGroups` (per query
  text: rows read and written, duration), `r2OperationsAdaptiveGroups`,
  `queueMessageOperationsAdaptiveGroups`, `durableObjectsInvocationsAdaptiveGroups`. The tokens
  cannot read Workers Logs or Traces, so there is no per-route server timing.
- **Latency:** sequential `curl` from the ops server (Cloudflare colo CDG), 1 request a second,
  time to first byte. Staging keyed routes use a free-plan `gda_test_` key made through the
  staging self-serve page for this purpose; production is measured on public routes only.
- **Rows read by a query, locally:** Miniflare's D1 reports `meta.rows_read`. A freshly migrated
  test database has no ANALYZE statistics (`sqlite_stat1`), which reproduced the plans seen on
  staging; D1 can gather statistics (`PRAGMA optimize`), so a plan that depends on them can differ
  by database. Pin join order (`CROSS JOIN`, `INDEXED BY`) where it matters and assert the plan in
  a test.

## Pass 1 (GDA-PERF-1, 2026-12-04)

### Measurements (before)

Windows: staging 2026-12-02 19:00Z → 2026-12-04 01:00Z (30 h, all analytics the account had for
it); production 2026-12-03 20:00Z → 2026-12-04 01:00Z (6 h, since the first release).

**Latency, p50 / p95 time to first byte (n = 15 each):**

| Route | Staging | Production |
|---|---|---|
| `GET /v1/plans` (no D1) | 53 / 66 ms | 59 / 90 ms |
| `GET /v1/openapi.json` (82–92 KB, sent brotli ~10 KB) | 45 / 67 ms | 58 / 88 ms |
| `GET /v1/health` (D1) | 86 / 107 ms | 100 / 155 ms |
| `GET /v1/usage` (key: auth + limiter only) | 105 / 144 ms | — |
| `GET /v1/ranks?limit=100` | 116 / 158 ms | — |
| `GET /v1/charts/global-top?limit=100` | 123 / 158 ms | — |
| `GET /v1/games/{id}/prices` | 114 / 162 ms | — |
| `GET /v1/prices/steam?region=us&limit=100` | 160 / 252 ms | — |
| `GET /v1/games/{id}/rank` | 218 / 267 ms | — |
| **`GET /v1/deals?limit=50`** | **294 / 370 ms** | — |

`/v1/deals?limit=50` by store fan-out (n = 8): one store (steam) 135 ms, one store (gamersgate)
172 ms, all stores (7 on the page) 301 ms. The page's store count, not its size, drives latency.

**Worker invocations (30 h staging / 6 h production):**

| | Staging | Production |
|---|---|---|
| fetch | 2,696 · CPU p50 7 ms, p99 151 ms | 84 · CPU p50 2 ms, p99 9 ms |
| queue | 4,047 · CPU p50 15 ms, p99 439 ms · wall p50 3.3 s | 1,181 · CPU p50 11 ms, p99 360 ms · wall p50 4.4 s |
| cron | 26 · CPU avg 110 ms | 5 · CPU avg 169 ms |
| errors | 0 | 0 |

**D1:**

| | Staging (30 h) | Production (6 h) |
|---|---|---|
| Rows read | 2,958 M | 4.1 M |
| Rows written | 11.6 M (IGDB dump import and table rebuilds) | 2.0 M (first catalog import) |
| Rows read per hour, p50 | 67 k | 567 k (import) |
| Queries per hour, p50 | 816 | 6,297 (import) |

One query family was **93% of all staging rows read and the largest share of D1 time**: the
reseller-to-catalog id lookup in `src/stores/catalog-map.ts` (GMG and 2Game linking, run from the
price refresh). 34 calls, all in the 2026-12-03 18:00Z hour, read 2,758 M rows: 76 M rows per
500-key Steam batch (p50 9.3 s) and 132 M per IGDB batch (p50 16.4 s, half of D1's 30 s limit).

Per-request D1 reads on the API path are small: key lookup 2 rows (then cached), deals candidates
~250 rows, current prices ~18 rows and price history ~180 rows per store batch.

**Edge cache:** the Cache API is a no-op on workers.dev, where both environments run, so API
responses have no edge cache. Deals and per-game offers have a 60 s isolate-memory cache
(`src/offers/cache.ts`); repeated identical deals requests hit it 2 times in 14 (requests
spread over isolates). IGDB images: no image traffic in either window (no R2 reads of image
objects), so there is no hit rate to report yet.

**R2, Queues, Durable Objects:** R2 staging 862 PutObject (raw responses, archives), production
613 HeadObject (hourly archive-marker checks). Queue consumers ran 4,047 (staging) and 1,181
(production) batches. Limiter and image Durable Objects: 126 (staging) and 7 (production)
requests. All are far inside the included amounts.

### Projected monthly cost at 10x current traffic

List prices (Workers Paid, $5/month base, included amounts shared by the whole account): Workers
10 M requests and 30 M CPU-ms included, then $0.30/M requests and $0.02/M CPU-ms; D1 25 B rows
read and 50 M rows written included, then $0.001/M read and $1.00/M written; Queues 1 M operations
included, then $0.40/M; R2 1 M Class A and 10 M Class B included; Durable Objects 1 M requests
included.

Per environment, from the staging window (it runs every job), with API traffic x10 and
background jobs as they are (they scale with catalog and store count, not traffic):

| Item | Now / month | 10x traffic / month | Cost |
|---|---|---|---|
| Worker requests | ~165 k | ~0.8 M | included |
| Worker CPU | ~5 M ms | ~14 M ms | included |
| D1 rows read, steady | ~50 M | ~60 M | included |
| D1 rows written, steady | ~3.4 M | ~3.5 M | included |
| D1 rows read, reseller linking (before fix) | 2.9 B per run | same | **~$151/month for both environments if it runs daily** (2 × 88 B rows against the account's one 25 B allowance; ~$63 for one environment alone) |
| Queue operations, R2, Durable Objects | < 0.2 M each | < 0.5 M each | included |

Before this pass the only line that leaves the included amounts is the reseller linking scan, and
it grows with the catalog (rows read ≈ keys × rows of the provider), so it also heads for D1's
30 s query limit. After fix 1 it costs ~1,000 rows per 500-key batch, and both environments at 10x
traffic stay inside the $5 base plan.

### Fixes

1. **Reseller id lookup: one primary-key seek per id** (`src/stores/catalog-map.ts`). Without
   statistics for the table (the staging rows read show the plan in use), for `json_each(?) JOIN game_external_ids ON provider = 'steam' AND
   external_id = keys.value` SQLite chose to walk every row of the provider (the literal prefix of
   the primary key) and rescan the key list for each. `CROSS JOIN` fixes the loop order.
   - Before → after, local D1 (5,010 Steam ids, 500 keys): **2,511,012 → 500 rows read**, 91 ms →
     <1 ms. Staging before: 76 M rows and 9.3 s per Steam batch, 132 M rows and 16.4 s per IGDB
     batch.
   - Guard: `test/stores/catalog-map.test.ts` asserts the plan (`SEARCH ids USING PRIMARY KEY
     (provider=? AND external_id=?)`) and that rows read stay ≤ 2 per key.
2. **Per-game offers: stores share D1 batches** (`src/offers/game.ts`, `src/prices/read.ts`).
   `readOffers` sent one D1 batch per store in parallel, and D1 runs a database's requests one at
   a time, so they queued. `readCurrentPrices` is now built from `currentPricesRead` (statements
   plus a parser), and `readOffers` packs the stores' statements into batches of up to 32 (a
   store's read is never split, so one store with 301+ ids is a single larger batch), so a
   deals page of up to ~10 stores is one batch and a game with many listings across every region
   still splits into batches that stay well inside D1's time limit. Serves
   `/v1/deals`, `GET /v1/games/{id}/prices` and `POST /v1/games/prices`.
   - Before → after: D1 requests for prices on a deals page = number of stores (7 on staging's
     `limit=50` page) → 1.
3. **Deals catalog mapping in one statement** (`src/offers/deals.ts`). The mapping read and the
   merge-chain walk (`terminals`) were two sequential round trips; they are one recursive
   statement now, also with `CROSS JOIN` order, walking each distinct mapped game's chain once.
   - Before → after (fixes 2 and 3 together): D1 requests per deals page 1 + stores + 2 → 3, and
     sequential round trips 3 → 2 (pages spanning more than ~10 stores use a second, parallel
     price batch). Test: `test/offers.test.ts` "reads a page across stores in
     three D1 requests" (5 before on its two-store page).
   - Staging latency after deploy: recorded below.

### After (staging, measured after the merge deploys)

Staging on b02e618 (includes #99 as adbb894), 2026-12-04, same method as the before numbers
(p50 / p95, time to first byte):

| Route | Before | After |
|---|---|---|
| `GET /v1/deals?limit=50`, all stores (7 on the page), n = 15 twice | 294 / 370 ms | 262–272 / 487–496 ms |
| same, cache misses forced (distinct `min_discount`), n = 15 | ~290 ms (n = 6) | 282 / 319 ms |
| `GET /v1/deals?limit=50&store=steam`, n = 8 | 135 ms | 129 / 169 ms |
| `GET /v1/deals?limit=50&store=gamersgate`, n = 8 | 172 ms | 152 / 184 ms |
| `GET /v1/deals?limit=10`, n = 10 | 154 ms (n = 8) | 149 / 189 ms |
| `GET /v1/games/{id}/prices`, n = 15 | 114 / 162 ms | 121 / 139 ms |
| `GET /v1/usage` (baseline), n = 10 | 105 / 144 ms | 103 / 137 ms |

Fixes 2 and 3 cut D1 requests per deals page from 10 to 3, but the p50 gain is ~25 ms (≈ 10%),
not the ~130 ms the store fan-out suggested. Queuing of parallel per-store requests was only a
small part of it; most of the multi-store cost is executing the stores' statements (current rows,
check rows and history per store), which a shared batch still runs one after another. The p95
tail (~490 ms) is noise from single slow requests in both after runs. Next pass: time the batch's
statements on a multi-store page; the history statements (12- and 3-month lows, one per 10
products per store) are the likely bulk.

Fix 1 on staging: the reseller linking job has not run since the deploy (no linking query in the
D1 query log for the 3 hours after it). The local guard measures 2,511,012 → 500 rows read per
500-key batch; confirm the staging rows read on the next run in pass 2.

### Next candidates

1. **Deals isolate-cache hit rate (2 in 14).** On workers.dev the cache lives per isolate. A
   custom domain would enable the Cache API (edge cache per colo) for deals and per-game offers,
   or a small shared cache (KV, or the R2 bucket for the hottest pages) would. Needs a domain or
   binding decision.
2. **Global IGDB popularity join** (`src/global/*`, owned by GDA-GLOBAL-2): `SELECT
   p.popularity_type, p.rank, ids.game_id FROM global_igdb_popularity AS p JOIN game_external_ids`
   reads ~4,000 rows per call at 41 ms p50 on staging; check it for the same loop-order trap.
   `GET /v1/games/{id}/rank` (218 ms p50) is the slowest keyed route after deals.
3. **D1 read replication for keyed reads.** Keyed routes cost ~50 ms over `/v1/plans` from
   Europe (one D1 round trip to the primary). D1's Sessions API with read replicas would serve
   reads from a nearby replica; measure the deals and offers p50 by region first.
