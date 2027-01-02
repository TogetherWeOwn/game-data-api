# Cost and performance

Standing cost, performance and customer-experience loop for the Game Data API. Each pass records
what was measured, what changed (with before and after numbers) and the next candidates. Read
[`docs/internals/01_architecture.md`](internals/01_architecture.md) and [`docs/operations/10_deployments.md`](operations/10_deployments.md) first.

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

## Catalog mapping batch (10X-MAPPING-BATCH)

`npx vitest run test/batch-mappings.test.ts --reporter=verbose` compares 100 sequential keyed
single-ID requests with one keyed batch for the same 100 store IDs. The local Worker and D1
fixture covers 30 canonical games with three store IDs each, including merged aliases, and
10 misses. Authentication is warm and the single-ID catalog responses are uncached.

| Local run         | HTTP requests and metered units | Catalog D1 statements | D1 rows read | Elapsed |
| ----------------- | ------------------------------: | --------------------: | -----------: | ------: |
| Single-ID lookups |                             100 |                   100 |        1,434 |  367 ms |
| Batch             |                               1 |                     1 |          788 |    5 ms |

Elapsed time covers routing and response parsing in the local Worker harness, using the same D1
read session setup on both paths. The batch binds
one JSON value and drives primary-key seeks from at most 100 unique submitted IDs. It groups
hits by canonical game and uses the existing indexes for merged aliases and their mapping
rows. Work grows with the submitted IDs and the mappings attached to their games.

## Global popularity refresh writes

Migration 0031 is additive. The new Worker reads the existing per-row timestamps at cutover.
After a type is successfully fetched, its freshness timestamp and any input changes commit in
one D1 transaction. An empty fetch removes that type's inputs and advances its timestamp.

If reverting to a Worker that reads only per-row timestamps, stop the new popularity writer
and rehydrate the legacy timestamps before resuming the old Worker. Rehearse this on local D1
and apply the update through the protected rollback path.

```sql
UPDATE global_igdb_popularity AS p SET updated_at = f.fetched_at
FROM global_igdb_popularity_freshness AS f
WHERE f.popularity_type = p.popularity_type AND f.fetched_at > p.updated_at;
```

For rollout measurement, use `d1QueriesAdaptiveGroups` on production D1. Compare the first
complete UTC window on the new build with a baseline with matching popularity upsert and
blend query counts. Sum reads and writes across the popularity delete, input upsert, type
freshness upsert and blend input lookup, and report refresh and blend counts with the totals.
Use synthetic replay for exact parity of ranks and internal display values.

## Hourly cron job timings

Run the readout for a completed UTC day while the Workers Logs are still retained. Set
`CF_ACCOUNT_ID` and the environment's `CF_ANALYTICS_TOKEN` from secure-drop. Set
`CF_OBSERVABILITY_TOKEN` from the account's existing Workers Observability Read credential.

```sh
node scripts/read-cron-timings.mjs game-data-api-production YYYY-MM-DD
```

The readout includes nearest-rank p50 and p95 in milliseconds, sample counts, rejected counts
per job (broken out by `error_class`: `d1_busy`, `d1_error`, `r2`, `subrequests`, `timeout`, `other`, or
`unclassified` for a run by a build before the class existed), and the job with the highest observed p95. Jobs run concurrently, so their times overlap.
Job and handler timers measure elapsed time visible to the Worker. Cloudflare's clocks advance
after I/O. The independent whole-invocation wall percentiles and request count come from
Workers Analytics for the same UTC window and include failed invocations.

The hourly schedule produces 24 expected slots. Use the first production day marked `complete`
after rollout and record the window, build, results, and slowest job in the product log. Missing
slots, extra runs, or unequal sample counts mark the day incomplete. A Worker terminated before
its jobs settle can appear in Analytics without a matching summary.

Logging overhead is one event per completed cron and zero additional Worker requests or writes.
The readout measures UTF-8 bytes of the structured application payload, before Cloudflare metadata
and storage accounting. Use the payload total for the day and the event count in the next cost pass.

### D1 rows per hourly job

Each of the 14 jobs in `runScheduled` gets its own D1 counter. The counter replaces any
job-supplied row totals in `cron_summary` and preserves the other fields. It sums metadata
from completed statements, including batches and sessions. It uses `all()` for `first()`
because D1 omits metadata from `first()`. Failed statements without metadata, `raw()` and
`exec()` contribute no counts. No hourly job uses either of those methods.

`scripts/read-cron-timings.mjs` reports p50 and p95 reads and writes per job. It accepts
older successful `mapping_status` records with reads and R2 counts only. Missing write
counts leave `d1_rows_reported_by_every_job` false.

Run `npx vitest run test/cron-scan-budget.test.ts` on local D1. The fixture uses 500 priced
products per store at N and 2,000 at 4N for Steam, GOG and Xbox. The table shows rows read.
The default limit is `max(1.5 × reads(N), 200)`. Four jobs use absolute limits because they
scan current prices, dispatch records, freshness checks or catalog mappings. The test
requires each exception in `SCALING_JOBS` to exceed the default on at least one tick.

| Job                       | Midday N | Midday 4N | Opening N | Opening 4N | 4N ceiling |
| ------------------------- | -------: | --------: | --------: | ---------: | ---------: |
| `sale_windows`            |    1,507 |     6,007 |     1,507 |      6,007 |      9,000 |
| `prices`                  |   19,228 |    76,538 |    19,854 |     78,674 |    120,000 |
| `price_freshness`         |      382 |     1,282 |       382 |      1,282 |      2,000 |
| `price_alerts`            |        5 |         5 |         5 |          5 |    Default |
| `news_takedowns`          |        6 |         6 |         6 |          6 |    Default |
| `catalog`                 |        6 |         6 |         6 |          6 |    Default |
| `subscriptions`           |        1 |         1 |         1 |          1 |    Default |
| `global`                  |        0 |         0 |         0 |          0 |    Default |
| `igdb_dump`               |        1 |         1 |         1 |          1 |    Default |
| `signup_prune`            |        1 |         1 |         1 |          1 |    Default |
| `signup_opening_tracking` |        1 |         1 |         0 |          0 |    Default |
| `map_decisions`           |        1 |         1 |         1 |          1 |    Default |
| `mapping_status`          |    3,501 |    14,001 |     3,501 |     14,001 |     21,000 |
| `endpoint_status`         |        0 |         0 |         0 |          0 |    Default |

The fixture stubs queues and omits Cloudflare credentials, so it skips queue consumers
and the credentialed endpoint status path. Alert delivery, usage and subscription tables
stay empty. Scans of those tables can pass undetected.

To reproduce the failure locally, add `await env.DB.prepare("SELECT COUNT(*) FROM price_current").all()`
to `schedulePriceAlerts` and rerun the test. Remove the line after the check.

### Mapping status coverage

The hourly mapping job reads up to 8,000 regional prices per D1 keyset page. It counts a
product once if any region has a price and publishes a complete R2 snapshot after all pages
and review counts succeed. The snapshot keeps its existing conditional-write and tick checks.

For the rollout, record the first complete, single-build production UTC day with 24 fulfilled
mapping jobs. Use the mapping job's wall p95 and the readout's `mapping_status_usage` totals
for D1 rows and R2 HEAD and PUT attempts. Require 24 usage samples for the comparison and
verify that the snapshot advances during rollout. For the pre-change baseline, sum D1 Query
Analytics for the boundary lookup, coverage range query and review count over comparable
slots. A successful legacy publication
without a race used one HEAD and one PUT. Record legacy R2 counts as derived from that path.

## Sale-window region count index (PERF-SALE-WINDOWS-REGION-COUNT-INDEX, 2026-12-05)

The hourly `observeSaleWindows` count (`src/prices/observed-sale.ts`) counts one store's priced and
discounted products in its default region. `price_current` is keyed `(store, product_id, region)`,
so the count scanned every region of the store: `SEARCH price_current USING PRIMARY KEY (store=?)`.
Steam has six regions, so it read six rows for each one counted. The hourly crons at 20:07 and
21:07 UTC on Dec 5 failed on D1 overload under this scan's load. Migration 0051 adds the partial
covering index `price_current_region_discount ON price_current(store, region, discount_percent)
WHERE status = 'priced'`. The count already repeats `status = 'priced'`, so `observed-sale.ts` is
unchanged. The plan becomes `SEARCH price_current USING COVERING INDEX price_current_region_discount
(store=? AND region=?)`.

Replay: `node scripts/benchmark-sale-window-count.mjs [--build 850000]` on local Miniflare D1 with
all migrations. It applies everything except 0051, runs the real `observeSaleWindows` and records
the count statement per store, then applies 0051 to the same rows and repeats. The fixture has six
Steam regions plus GOG and Epic in `us`, 10,000 products each (80,000 rows). In every region 1 row
in 20 is `unavailable` and 1 in 20 `no_price` (NULL discount), a third of the priced rows are at
0 percent and the rest discounted 1–89 percent, with a different phase per region so a miscounted
region shows. Every count equals the closed-form expectation, and is identical before and after.

| Count statement (`meta.rows_read`)    |  Before |   After | Counts (priced / discounted) |
| ------------------------------------- | ------: | ------: | ---------------------------- |
| Steam `us`, six regions of 10,000     |  60,000 |   9,000 | 9,000 / 6,000                |
| GOG `us`                              |  10,001 |   9,001 | 9,000 / 6,000                |
| Epic `us`                             |  10,001 |   9,001 | 9,000 / 5,999                |
| Steam `us` on the 850,000-row fixture | 722,496 | 108,375 | 108,375 / 72,250             |

Steam reads 15% of its former rows (target: at most a third). Stores with one region read what
they did, minus their non-priced rows. The 850,000-row fixture is 85% Steam in six regions, the
opening-day shape: one hourly Steam count falls from about 722,000 rows read to about 108,000.

`rows_written` of a `price_current` write, same fixture, before → after:

| Write                                                              | Before | After |
| ------------------------------------------------------------------ | -----: | ----: |
| Insert of a new discounted offer                                   |      5 |     6 |
| Upsert (`CURRENT_SQL` conflict clause) changing `discount_percent` |      5 |     6 |
| Upsert changing the final price, same discount                     |      5 |     6 |
| Upsert whose `state_key` is unchanged (writes no row)              |      0 |     0 |
| `UPDATE` writing the same `discount_percent` back                  |      5 |     6 |
| `UPDATE` of `changed_at` only                                      |      2 |     2 |

The price refresh upsert lists `discount_percent` in its `SET`, so an offer whose price changes writes
one more row (the index entry). A change of sale date alone does not (see
[Sale date writes](#sale-date-writes-2026-12-23)), and an offer that changes nothing still writes none. Only `status = 'priced'`
rows enter the index. That is at most one extra row per changed priced `price_current` row: +20% of the
five rows a discounted offer writes, and +100% (1 row to 2) for a priced offer at 0%. If every one of the
380,000–544,000 rows written on a sale day were a changed priced `price_current` write, the ceiling is
380,000–544,000 extra rows a day. The real share is far lower, because snapshots, confirmations and
queue bookkeeping make up most of the writes and most offers do not change in a given hour. Check the
real figure after release in `GET /v1/prices/status` (D1 rows written per day).

The `RECONFIRMED_DISCOUNTED` count (`src/prices/observed-sale.ts`) has the same store, region and
priced predicate, so its plan can also use this index. It still reads the table for `changed_at`, so it
is not covered; the saving there was not measured and is not claimed above.

### One-off `CREATE INDEX` on the 850,000-row table

The migration is `-- d1: planned index build`. It applies in the production deploy that
ships it.

| Local run, 850,000 `price_current` rows (765,004 priced) |                                    Wall time |                                  `rows_written` |
| -------------------------------------------------------- | -------------------------------------------: | ----------------------------------------------: |
| `CREATE INDEX`, three builds on the same rows            | 0.45–0.90 s (mean 0.5–0.7 s across two runs) | 765,005 (765,004 entries + SQLite's schema row) |
| The same migration on the 80,000-row fixture             |                                       0.22 s |                                      72,001 + 1 |

Local wall time is not D1's. The nearest production measurement is the Dec 4 build of
`game_price_snapshot_public_history` (`d1QueriesAdaptiveGroups`, production database, 21:00 UTC hour):
3 executions, 13.9 s of query time and 2,390,193 rows written in total, so about 797,000 rows and
about 4.6 s each if the three were equal. Migration 0051 writes about 765,000 rows, so expect about
4–5 s on production D1, and the worst case if one execution took the whole 13.9 s is over the 10 s
overload window. A single statement at this size **can** reach D1's 10 s window; it is not
expected to, with about a 2x margin. While it runs it holds D1's single writer, so concurrent
writes and reads queue behind it, and the build can also fail as overloaded when the hourly cron
(minute 7) or the five-minute cron (minute 35 half-hour sample) lands inside it.

Release notes: after the migration applies, record a read-only `EXPLAIN QUERY PLAN` of the
count on production so the D1 plan is checked, not inferred. To undo a build that succeeded, release a new
migration with `DROP INDEX price_current_region_discount`, away from the cron minutes like the build;
nothing in `src/` names the index, and without it the count returns to the primary-key scan.

Fallbacks, in order:

1. The deploy builds it at once, so start it away from minutes :05–:12 and :33–:40. A rejected build rolls back
   with the ledger unchanged (the migration is one transaction), so nothing is left half built;
   start **Deploy production** on a new tag (not a re-run of the old run).
2. If the build still overloads, shrink what it indexes: change the count to a
   `store = 'steam'`-literal statement per store and build a narrower partial index per store in
   separate migrations, each a fraction of the rows. That edits `observed-sale.ts`, which this row
   leaves alone, so it needs its own row. Until then the existing pacing and retry in
   `observeSaleWindows` keep the cron working on the old plan.

## Sale date writes (2026-12-23)

SQLite rewrites the entry of every index that has a column in an update's `SET`, even when the value is
equal. `CURRENT_SQL` sets the status, currency, price, discount and sellability of each changed offer, so
a store that only moved a sale's end rewrote all five `price_current` index entries of every offer.

`SALE_END_SQL` now runs between the history insert and `CURRENT_SQL`. It sets no indexed column except
`changed_at`, and takes only rows whose other indexed columns and stored low stay as they are.
`CURRENT_SQL` handles the rest as before. It covers batches and single offers that are discounted and
report a date or its absence. Two things keep it from slowing a page:

- `changes()` holds the number of history rows the statement before it stored. At zero it looks up no offer.
- The writer groups 1,000 offers instead of 250. Each group compiles its own statements, and a full page
  saves more there than the new statement costs.

`node scripts/benchmark-sale-end-writes.mjs <base commit>` runs both writers on local D1 with all
migrations. It asserts the same results, stored rows, alert drops, API responses, price export and R2
objects, and that every index matches its table, over 37 scenario steps and 120 random batches. Late
readings are compared with the base writer given the same reads in time order: 120 random batches with 33
late pages, and the late rows below, have to end with the same history, current price and lows. Local
counts for one read of discounted, resellable Fanatical offers, base 545b4ffe → candidate:

| Read of 2,000 offers                   | Changes | Statements |       Rows read |    Rows written |
| -------------------------------------- | ------: | ---------: | --------------: | --------------: |
| Every end one week later               |   2,000 |     18 → 8 | 38,000 → 48,000 | 22,001 → 14,001 |
| Unchanged                              |       0 |     18 → 8 |   8,024 → 8,010 |           1 → 1 |
| 20% one week later, 5% new prices      |     500 |     18 → 8 | 16,801 → 23,701 |   5,801 → 4,201 |
| 1 in 250 one week later                |       8 |     18 → 8 |  8,120 → 14,136 |         89 → 57 |
| Date learned, or withdrawn             |   2,000 |     18 → 8 | 38,000 → 48,000 | 22,001 → 14,001 |
| New prices, with or without a new date |   2,000 |     18 → 8 | 64,001 → 72,003 | 28,001 → 28,001 |
| One offer: one week later              |       1 |      4 → 5 |         19 → 24 |          12 → 8 |
| One offer: unchanged                   |       0 |      4 → 5 |           7 → 9 |           1 → 1 |

Late reads after migration 0052, compared with the historical base above:

| Late read of 2,000 offers                 | Changes stored |  Statements |       Rows read | Rows written |
| ----------------------------------------- | -------------: | ----------: | --------------: | -----------: |
| Same prices as the newer read             |              0 |      18 → 8 |  8,032 → 19,521 |        1 → 1 |
| 1 in 250 had another price for an hour    |             16 |     18 → 52 |  8,184 → 48,553 |     89 → 105 |
| Saw 2,000 new prices before the newer one |              0 | 18 → 14,012 | 8,032 → 172,341 |   1 → 24,001 |

Each late price that has to be placed takes its own five to seven statements in the one batch. D1 counts a
batch as one query, but the whole batch has to finish within 30 s. The 52 statements include three
planning queries and 49 statements in the committed batch. The benchmark also reports the eight
statements in the rejected first batch, for 60 total. D1 does not report reads for the rejected batch.
Against main `54da7019`, the sparse late case reads 14,220 → 48,553 rows and writes 97 → 121 rows
with the combined migrations. The largest case has only been measured locally.

A written row costs as much as 1,000 read rows. The worst mix that saves anything, one date in 250
offers, reads 752 more rows to save four writes. A page of new prices saves nothing and reads four or
five more rows per offer.

`--time 20` times both writers over SQLite in one process, compiling each statement every time. Median
CPU time of the candidate against the base, with 95% intervals:

| Read                              |         1 offer |      250 offers |      2,000 offers |
| --------------------------------- | --------------: | --------------: | ----------------: |
| Unchanged                         | 1.11 (+0.10 ms) | 1.06 (+0.17 ms) | 0.68 [0.65, 0.69] |
| Every end one week later          | 1.07 (+0.11 ms) | 0.94 (−0.41 ms) | 0.87 [0.82, 0.91] |
| 20% one week later, 5% new prices | 1.06 (+0.08 ms) | 1.06 (+0.22 ms) | 0.89 [0.84, 0.96] |
| 1 in 250 one week later           | 1.06 (+0.08 ms) | 1.10 (+0.24 ms) | 0.82 [0.79, 0.83] |
| New prices                        | 1.04 (+0.07 ms) | 1.00 (+0.15 ms) | 0.94 [0.90, 0.97] |

A page that fits one group pays for the extra statement, at most a quarter of a millisecond here.

The extra statement does not change when a sweep finishes. `node scripts/benchmark-sale-end-collection.mjs
<base commit> --rounds 0 --paced "unchanged,mixed,one week later,all prices"` runs the Worker's queue
handler from the base, the base again and the candidate, with production's queue settings, synthetic store
responses 250 ms late and the real clock. Each version collected the same 78,346 offers in every mix, with
no errors:

| Paced sweep    | Base, base again, candidate | Price rows written |
| -------------- | --------------------------: | -----------------: |
| Unchanged      |    395.3, 395.3 and 395.3 s |              0 → 0 |
| Mixed          |    395.3, 395.3 and 395.3 s |  180,320 → 161,504 |
| One week later |    395.4, 395.4 and 395.5 s |  861,806 → 548,422 |
| New prices     |    395.4, 395.4 and 395.4 s |  720,794 → 720,794 |

The dispatcher sets that time, and consumers were busy 5 to 6% of it. All counts are local, not billed.

## Global snapshot writes (2026-12-24)

Each hour's Global snapshot stores 1,000 rows. `global_blend_subject (subject, at)` cost one more write per
row, and only the lookup behind `GET /v1/games/{id}/rank` read it, for the newest hour. Migration 0058 drops
the index. The snapshot's one `global_blend_meta` row now holds a map from subject to rank.

Local D1, synthetic ranks, 192 hours stored:

| Per                                    |   Before |    After |
| -------------------------------------- | -------: | -------: |
| Hour with no rising game: rows written |    2,001 |    1,001 |
| Hour: rows read to build the map       |        0 |    1,000 |
| Hour: CPU of the snapshot's inserts    |  9.69 ms |  4.46 ms |
| Lookup: rows read                      |        2 |        4 |
| Lookup: SQLite time                    | 0.021 ms | 0.094 ms |

A full day writes 24,000 fewer rows. D1 does not count index entries for deletes, so the daily cleanup of old
snapshots costs the same. `global_blend_rising_24h` and `_7d` stay: they hold only games that gained, and
deployed code names them with `INDEXED BY`.

The Steam sampler has no such write. It sets `peak_24h`, the only indexed column it touches, in a separate
statement for apps whose peak moved.

## Pass 1 (GDA-PERF-1, 2026-12-04)

### Measurements (before)

Windows: staging 2026-12-02 19:00Z → 2026-12-04 01:00Z (30 h, all analytics the account had for
it); production 2026-12-03 20:00Z → 2026-12-04 01:00Z (6 h, since the first release).

**Latency, p50 / p95 time to first byte (n = 15 each):**

| Route                                                 | Staging          | Production   |
| ----------------------------------------------------- | ---------------- | ------------ |
| `GET /v1/plans` (no D1)                               | 53 / 66 ms       | 59 / 90 ms   |
| `GET /v1/openapi.json` (82–92 KB, sent brotli ~10 KB) | 45 / 67 ms       | 58 / 88 ms   |
| `GET /v1/health` (D1)                                 | 86 / 107 ms      | 100 / 155 ms |
| `GET /v1/usage` (key: auth + limiter only)            | 105 / 144 ms     | —            |
| `GET /v1/ranks?limit=100`                             | 116 / 158 ms     | —            |
| `GET /v1/charts/global-top?limit=100`                 | 123 / 158 ms     | —            |
| `GET /v1/games/{id}/prices`                           | 114 / 162 ms     | —            |
| `GET /v1/prices/steam?region=us&limit=100`            | 160 / 252 ms     | —            |
| `GET /v1/games/{id}/rank`                             | 218 / 267 ms     | —            |
| **`GET /v1/deals?limit=50`**                          | **294 / 370 ms** | —            |

`/v1/deals?limit=50` by store fan-out (n = 8): one store (steam) 135 ms, one store (gamersgate)
172 ms, all stores (7 on the page) 301 ms. The page's store count, not its size, drives latency.

**Worker invocations (30 h staging / 6 h production):**

|        | Staging                                            | Production                                         |
| ------ | -------------------------------------------------- | -------------------------------------------------- |
| fetch  | 2,696 · CPU p50 7 ms, p99 151 ms                   | 84 · CPU p50 2 ms, p99 9 ms                        |
| queue  | 4,047 · CPU p50 15 ms, p99 439 ms · wall p50 3.3 s | 1,181 · CPU p50 11 ms, p99 360 ms · wall p50 4.4 s |
| cron   | 26 · CPU avg 110 ms                                | 5 · CPU avg 169 ms                                 |
| errors | 0                                                  | 0                                                  |

**D1:**

|                         | Staging (30 h)                               | Production (6 h)             |
| ----------------------- | -------------------------------------------- | ---------------------------- |
| Rows read               | 2,958 M                                      | 4.1 M                        |
| Rows written            | 11.6 M (IGDB dump import and table rebuilds) | 2.0 M (first catalog import) |
| Rows read per hour, p50 | 67 k                                         | 567 k (import)               |
| Queries per hour, p50   | 816                                          | 6,297 (import)               |

One query family was **93% of all staging rows read and the largest share of D1 time**: the
reseller-to-catalog id lookup in `src/stores/catalog-map.ts` (GMG and 2Game linking, run from the
price refresh). 34 calls, all in the 2026-12-03 18:00Z hour, read 2,758 M rows: 76 M rows per
500-key Steam batch (p50 9.3 s) and 132 M per IGDB batch (p50 16.4 s, half of D1's 30 s limit).

Per-request D1 reads on the API path are small: key lookup 2 rows (then cached), deals candidates
~250 rows, current prices ~18 rows and price history ~180 rows per store batch.

**Edge cache:** this pass observed no edge hits for keyed API reads. Deals and per-game
offers had a 60 s isolate-memory cache (`src/offers/cache.ts`). Repeated identical deals
requests hit it 2 times in 14 across isolates. The pass had no IGDB image sample. See
[the image probe](#igdb-image-cache-on-staging-2026-12-04) for observed hits on `workers.dev`.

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

| Item                                        | Now / month   | 10x traffic / month | Cost                                                                                                                                            |
| ------------------------------------------- | ------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker requests                             | ~165 k        | ~0.8 M              | included                                                                                                                                        |
| Worker CPU                                  | ~5 M ms       | ~14 M ms            | included                                                                                                                                        |
| D1 rows read, steady                        | ~50 M         | ~60 M               | included                                                                                                                                        |
| D1 rows written, steady                     | ~3.4 M        | ~3.5 M              | included                                                                                                                                        |
| D1 rows read, reseller linking (before fix) | 2.9 B per run | same                | **~$151/month for both environments if it runs daily** (2 × 88 B rows against the account's one 25 B allowance; ~$63 for one environment alone) |
| Queue operations, R2, Durable Objects       | < 0.2 M each  | < 0.5 M each        | included                                                                                                                                        |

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

| Route                                                              | Before          | After                |
| ------------------------------------------------------------------ | --------------- | -------------------- |
| `GET /v1/deals?limit=50`, all stores (7 on the page), n = 15 twice | 294 / 370 ms    | 262–272 / 487–496 ms |
| same, cache misses forced (distinct `min_discount`), n = 15        | ~290 ms (n = 6) | 282 / 319 ms         |
| `GET /v1/deals?limit=50&store=steam`, n = 8                        | 135 ms          | 129 / 169 ms         |
| `GET /v1/deals?limit=50&store=gamersgate`, n = 8                   | 172 ms          | 152 / 184 ms         |
| `GET /v1/deals?limit=10`, n = 10                                   | 154 ms (n = 8)  | 149 / 189 ms         |
| `GET /v1/games/{id}/prices`, n = 15                                | 114 / 162 ms    | 121 / 139 ms         |
| `GET /v1/usage` (baseline), n = 10                                 | 105 / 144 ms    | 103 / 137 ms         |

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

1. **Deals isolate-cache hit rate (2 in 14).** Measure the per-colo edge hit rate for deals and
   per-game offers after the keyed read cache in Pass 2.
2. **Global IGDB popularity join** (`src/global/*`, owned by GDA-GLOBAL-2): `SELECT
   p.popularity_type, p.rank, ids.game_id FROM global_igdb_popularity AS p JOIN game_external_ids`
   reads ~4,000 rows per call at 41 ms p50 on staging; check it for the same loop-order trap.
   `GET /v1/games/{id}/rank` (218 ms p50) is the slowest keyed route after deals.
3. **D1 read replication for keyed reads.** See the
   [regional primary and replica measurements](#d1-read-replicas-2026-12-04).

## Pass 2 (GDA-COSTPERF, 2026-12-04)

### Production baseline

Cloudflare GraphQL, 02:29–14:19 UTC on December 4. Production health reported `b22ebf3`;
the code audit and staging baseline used `85ef0ff` from `origin/main`. CPU percentiles
are for successful invocations. Analytics Engine route percentiles cover gateway overhead
(authentication and admission). The dataset did not measure handler latency at this baseline. It now also records the request duration in `double5`, which the public status page reads.

| Production signal           |                                                                           Observed |
| --------------------------- | ---------------------------------------------------------------------------------: |
| Fetch                       |                                                   243, CPU p50 / p95 3.7 / 15.0 ms |
| Queue                       | 6,190 successful, CPU p50 / p95 13.3 / 314.8 ms, wall 2.8 / 34.0 s, 6 disconnected |
| Cron                        |                                     12, CPU p50 / p95 194 / 313 ms, wall 48 / 95 s |
| D1                          |                                              26.9 M rows read, 5.77 M rows written |
| R2                          |                                           17,624 HEAD, 41 GET, 10 LIST, 11,245 PUT |
| Production refresh queue    |           42,606 writes, 49,798 reads, 41,876 deletes, 134,280 billable operations |
| Metered deals               |                                          9 requests, gateway p50 / p95 47 / 197 ms |
| Metered game catalog search |                                           3 requests, gateway p50 / p95 28 / 53 ms |

Over 60% of sampled D1 rows read and the largest share of summed query time came from the
two price-refresh statements beginning `WITH resolved` (16.6 M rows, roughly 20 min of summed
query duration). The next ingest statement, the `price_check` upsert, read 4.34 M rows. These
are in the STORES-INGEST lane. The public health summary read 603 k rows across 80 calls and
already has a 60-second isolate TTL. The former reseller mapping scan did not appear among the
top queries in this window.

The hourly Worker dispatches six jobs independently. Store scheduling issues up to seven
archive-marker HEADs per adapter per tick, then checks manifests, canaries and due work.
Refresh sends pack up to 100 messages and 256 KB into each batch. Global sends two sampling
slots and one hourly rollup, with at most one send batch per sampling slot. The consumer handles
up to 10 messages per invocation and two concurrent invocations, with messages handled in
sequence and individual retries. The R2 aggregate has no object-path breakdown. Producer
batching reduces calls while the billable operation count follows the messages.

### Changes and measured results

Game searches, lookups, deals, game offers and store price GETs share a bounded one-minute
Cache API and isolate cache. Keys include the origin, build, plan and the inputs the route
uses. The gateway authenticates, applies entitlements and charges quota before reuse. Rate
limit headers and request IDs are generated on every call. Client responses use
`private, no-store`. Price entries expire at the earliest applicable staleness deadline or
deal end. The longest cache lifetime is well inside the lifetime of a newly signed image URL.

| SQLite plan in local D1                                 |                         Before |                                 After |
| ------------------------------------------------------- | -----------------------------: | ------------------------------------: |
| Catalog prefix, 20 results near the end of 10,000 names |         Index scan, 9,970 rows |                  Index range, 20 rows |
| Steam confirmation, one bucket out of 64                | Store and region seek, 65 rows | Store, region and bucket seek, 3 rows |

The catalog prefix uses explicit bounds on the existing NOCASE `games_name_search` index.
The confirmation query includes the third primary-key column when the store has no HOT
listing pages. Deal candidates still seek their partial indexes, and bounded price-history
reads use the snapshot primary key. Both fixes use existing indexes.

| GET route                                | Staging before, p50 / p95 | Local warm before → after, p50 / p95 |
| ---------------------------------------- | ------------------------: | -----------------------------------: |
| `/v1/games?q=…`                          |     Internal key required |                   2 / 10 → <1 / 1 ms |
| `/v1/games/external/steam/730`           |              149 / 365 ms |                    1 / 4 → <1 / 1 ms |
| `/v1/deals?limit=50`                     |            717 / 1,218 ms |                    1 / 2 → <1 / 1 ms |
| `/v1/prices/steam?region=us&limit=100`   |              192 / 372 ms |                    4 / 9 → <1 / 1 ms |
| `/v1/prices/steam/730?region=us`         |              169 / 286 ms |                   2 / 10 → <1 / 1 ms |
| `/v1/games/{id}/prices?region=us`        |              190 / 247 ms |                    1 / 4 → <1 / 1 ms |
| `/v1/prices/steam/730/history?region=us` |              140 / 182 ms |                    1 / 3 → <1 / 1 ms |

Staging had 15 sequential TTFB samples per route in multiple European Cloudflare locations.
Local Workers had 40 warm response samples per route, after five warm-ups, on the same
synthetic catalog with 150 current Steam prices. The clock resolves to whole milliseconds.
Local cache misses also paid Cache API overhead, for example 11 / 20 ms for catalog search and
6 / 11 ms for the Steam listing. A local test served a Cache API hit after resetting isolate
state and exercised unauthorized, wrong-plan and exhausted-quota requests against that entry.
Use the preview site of this PR to measure actual `X-Read-Cache` hit rates and latency
on `workers.dev`. Cloudflare documents full Cache API support on custom domains.
[Cloudflare Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/)

### Monthly cost estimate

If the observed production workload repeated for 30 days, it would consume about 393 k Worker
invocations, 38.8 M CPU-ms, 1.64 B D1 rows read, 351 M D1 rows written, 8.17 M Queue operations,
685 k R2 Class A operations and 1.07 M Class B operations. Using the full account allowances
for this estimate gives about **$309/month** before and after the read-path change. That is
the $5 Workers base, $301 for D1 write overage, $2.87 for Queue overage and $0.18 for CPU
overage, before storage or shared-account consumption. The window includes heavy refresh and
catalog activity, so this is a run-rate scenario. Cache hits eliminate handler D1 reads and
the two query changes save rows on misses. The measured volume is well within the D1 read
allowance, so neither changes this bill estimate at the shown traffic.
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) ·
[D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) ·
[Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/) ·
[R2 pricing](https://developers.cloudflare.com/r2/pricing/)

## Price refresh write queries (Release 7)

The Pass 2 production sample (02:29–14:19 UTC on December 4) recorded 7,009,379
rows read for 1,619,339 per-offer snapshot statements and 9,609,504 rows for
1,649,843 per-offer current-price statements. The confirmation upsert read 4,344,965
rows across 16,846 calls. [The batched write change](https://github.com/TogetherWeOwn/game-data-api/pull/105)
shipped both replacements before this pass. Production on `ff2ba99` showed no legacy
`WITH resolved` statements in the 17:34–18:35 UTC sample. Its batched snapshot and
current-price statements read 694,716 and 165,837 rows respectively. Production had
yet to ship the Steam heat schedule and its overlapping confirmation keys.

The snapshot statement now rejects a replay before expanding the offers. When a group
has a changed offer, it collects once the checks that read after it: its own, the named keys
of a batch read, and every non-bucket key of the store and region, so a
changed Xbox HOT page reads about one row per check key of its market, and a changed Steam bucket
reads none of the store's other bucket checks. It inspects
confirmations per product only when such a check exists. An unchanged group reads no more
than before. A late reading aborts the batch, and `applyOffers` reads its neighbours and
records it in time order, or as a `price_point` row when it cannot be ordered (plus one for
another reader's unchanged confirmation of the same instant it conflicts with): two more
round trips, only for that reading. A reading recorded in time order dates the all-time low again from the
offer's public snapshots, since it can sit on either side of a currency change: about 3.5 rows read per
snapshot (measured locally, 8,759 for 2,500), with no extra write. Each `price_check` update also keeps, in `previous_read`, every product's confirmation before its last and the source of the read before the last, so a confirmation survives one more read that lists its product. That adds no row write and about doubles the check row (measured locally: 4.9 KB to 10.1 KB for a 200-app Steam bucket, 0.6 KB to 1.4 KB for a 25-product page). A read that lists the same products as the one before it copies the map as text, about one row read per store call. Any other read merges the two maps, a few rows per product.

Rows read by one local refresh, main at 43ccaa4f against this writer:

| Read                                       |  main | this writer |
| ------------------------------------------ | ----: | ----------: |
| Steam bucket of 200, unchanged (two calls) |   814 |         820 |
| The same, one price changed                |   840 |         869 |
| The same, one late price (dropped on main) |   814 |       1,850 |
| Listing page of 200, unchanged             |   808 |         805 |
| Listing page of 1,000, one late price      | 4,008 |       9,108 |

The history route reads the product's points in the
plan window beside its changes; points exist only for such readings. The confirmation upsert reuses the new map when
all entries validated and counts retained confirmations in the merge when some entries
were rejected. The batched current-price statement keeps its primary-key probes. Two
alternative input shapes saved reads there but increased hosted SQL time.

### Isolated D1 comparison

On December 4, an isolated `*.workers.dev` Worker ran the same synthetic inputs through
`applyOffers` from `f6109bb` and the candidate using separate D1 databases with all
repository migrations applied. Both runs compared every ordered column of
`game_price_snapshot`, `price_current` and `price_check` after each operation, including
the serialized confirmation maps. All 8,139 row comparisons matched per pass, as did
the returned changes, D1 write counts and archive inputs. Fixtures included fresh
inserts, unchanged prices, replay, a newer overlapping unit that only confirmed some
products, six older checks, rejected and duplicate confirmation IDs, a newer recorded
failure, inherited sale and member prices, listing order, and a group boundary.
The comparison produced Cloudflare rays `a64cf8f9cca8fffb-AMS` and
`a64cfd33ada54f72-AMS` with the before/after bindings swapped.

| Refresh run                                    | Snapshot reads, before → after | Current reads, before → after | Confirmation reads, before → after |
| ---------------------------------------------- | -----------------------------: | ----------------------------: | ---------------------------------: |
| Insert 250 offers                              |                  1,250 → 1,250 |                 1,000 → 1,000 |                          250 → 250 |
| Confirm 250 unchanged offers                   |                      503 → 503 |                     250 → 250 |                          500 → 250 |
| Replay 250 offers                              |                        253 → 3 |                     250 → 250 |                          250 → 250 |
| Resolve 250 offers across six older check rows |                    3,601 → 613 |                     375 → 375 |                          500 → 250 |
| Merge a partial confirmation                   |                      383 → 383 |                     190 → 190 |                          442 → 411 |
| **All 14 runs**                                |              **9,058 → 5,822** |             **4,168 → 4,168** |                  **3,069 → 1,995** |

The 36% reduction in snapshot reads added about 2 ms of total snapshot SQL time across
each database's 14-run pass (41.0 → 42.9 ms and 82.0 → 83.7 ms). Confirmation SQL time
fell from 3.4 to 2.4 ms and from 6.6 to 5.3 ms.

### 30-day D1 estimate

Repeating the 61-minute production sample would yield **6.37 B reads and 49.41 M
writes per month**. Applying the isolated before/after read ratios to that window's
snapshot and confirmation traffic, with the other queries and all writes held fixed,
gives **6.15 B reads and 49.41 M writes**. That is about **222 M fewer reads** in this
scenario. D1 usage overage is **$0/month before and after** with the full Workers Paid
account allowances (25 B reads and 50 M writes). If the account has already exhausted
its read allowance, the same reduction is worth about **$0.22/month** at list price.
The fixture mix includes overlapping Steam checks and replays, so the estimate depends
on their actual frequency after Release 7. [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/)

## Archive scheduling (2026-12-04)

The hourly cron now lists R2 completion markers by date across all stores. Each existing
per-store marker proves a complete archive. If LIST misses it, the scheduler checks the legacy
marker with HEAD. It copies at most eight legacy markers after scheduling all stores each
hour. New exports write both marker keys after the final part, so a rollback can still find
completed days and retries can finish publishing a marker without rereading D1.

Matched local Workers replay, 24 hourly cron invocations per build, 34 stores and seven
completed days per store. Both builds used the same seeded R2 and migrated synthetic D1.
Queue sends were counted at the producer boundary. The replay covers the completed-day
path. On a first successful attempt, a newly archived store-day adds one marker PUT to the
legacy flow, and the consumer checks for a legacy marker with GET. Each legacy promotion costs
one GET and one PUT, with at most eight promotions per tick. Unindexed stores continue to
check their legacy markers until copied.

| Per replayed day                        |                  Before |                   After |
| --------------------------------------- | ----------------------: | ----------------------: |
| R2 completion probes                    |              5,712 HEAD |                 24 LIST |
| Other cron R2 operations                | 48 GET, 48 LIST, 24 PUT | 48 GET, 48 LIST, 24 PUT |
| D1 statements / batches                 |              3,432 / 24 |              3,432 / 24 |
| Refresh Queue messages / producer sends |               528 / 456 |               528 / 456 |
| Cron wall p95                           |                   89 ms |                   46 ms |

Production baseline, Cloudflare Analytics, Dec 3 19:00 UTC to Dec 4 19:00 UTC. The 22
successful cron invocations had 94.86 s wall p95 and 422 ms CPU p95. The production bucket
recorded 24,285 object HEADs, 286 GETs, 41 LISTs and 15,117 PUTs. Production D1 recorded
71,566,859 rows read and 11,421,196 written. The refresh queue recorded 55,122 writes,
62,766 reads and 54,644 deletes. These resource totals include all workloads. The matched
replay above isolates the archive scheduling change. Repeat the production comparison
after the first complete daily archive cycle of the release.

## Price archive in gzip (2026-12-25)

`archiveDay` and `archiveConfirmation` store their R2 objects as gzip. The keys, the text inside and the number
of R2 operations are the same as before. Completion markers stay plain, because the Worker reads them back.

One synthetic year, five stores, about 216,000 price changes. Every object that `main` wrote was compared with
the decoded object at the same key. All 220,643 objects of the three seeds matched byte for byte.

| R2 bytes, keys included   |      Before |      After | After / before |
| ------------------------- | ----------: | ---------: | -------------: |
| Daily changes, seed 1     | 111,445,119 |  7,268,820 |           6.5% |
| Confirmations, seed 1     | 102,230,230 | 53,834,080 |          52.7% |
| All of `history/`, seed 1 | 214,014,613 | 61,442,164 |          28.7% |
| All of `history/`, seed 2 | 213,656,334 | 61,582,540 |          28.8% |
| All of `history/`, seed 3 | 214,261,726 | 61,741,524 |          28.8% |

CPU of the whole local `workerd`, seed 1, six runs that alternate between the versions request by request. A second
copy of `main` shows the noise.

| Work                      | CPU, after / before | Two copies of `main` | D1 rows and R2 operations |
| ------------------------- | ------------------: | -------------------: | ------------------------: |
| Price write, 48 per run   | 1.01 (0.97 to 1.08) |         0.94 to 1.06 |                      same |
| Daily job, 8 days per run | 1.00 (0.98 to 1.02) |         0.98 to 1.03 |                      same |

Objects stored before this change stay plain. `gzip -dcf <file>` prints both kinds. Nothing
rewrites the stored days, so the saving starts with new ones.

## IGDB image cache on staging (2026-12-04)

The R2 mirror and Cloudflare Cache API were already on `main`. The staging probe used build
`5eff688` on `game-data-api-staging.5150.workers.dev`. It selected one cover and one screenshot
each for Hollow Knight, Vampire Survivors and Balatro through the internal catalog API. It
fetched each of the six renditions once, then made five more passes through the same set. The
requests reached Cloudflare locations AMS, CDG and LHR. [Mirror PR](https://github.com/TogetherWeOwn/game-data-api/pull/22) ·
[Signed URL PR](https://github.com/TogetherWeOwn/game-data-api/pull/35)

| Staging requests                               | Before warming (6) | After warming (30) |
| ---------------------------------------------- | -----------------: | -----------------: |
| Cloudflare edge hits (`HIT`)                   |             0 (0%) |           21 (70%) |
| R2 mirror hits (`R2`)                          |             0 (0%) |            9 (30%) |
| IGDB fetch and R2 fill (`MISS`)                |           6 (100%) |             0 (0%) |
| Median time to first byte                      |             695 ms |            98.5 ms |
| R2 Class A writes inferred from response paths |                  6 |                  0 |
| R2 Class B reads inferred from response paths  |                 12 |                  9 |
| R2 operation cost at Standard list rates       |        $0.00003132 |        $0.00000324 |

Each `MISS` on this sequential path does two R2 reads and one write. Each `R2` does one read,
and `HIT` does zero R2 operations. Serving the 30 repeat requests from R2 alone would take 30
reads ($0.00001080). With the measured edge hit rate, they took nine reads, a 70% reduction
in R2 read cost. At that ratio, one million repeat requests would cost $0.108 in R2 reads,
compared with $0.36 from R2 alone. The six first fills stored 155,788 bytes (about $0.00000234
per month). These are proportional R2 estimates before billing units and account-wide allowances.
Worker invocations still occur on each request to verify its signature. [R2 pricing](https://developers.cloudflare.com/r2/pricing/)

The warm phase served all 30 JPEGs from edge or R2 with byte-for-byte matches to the first
responses. The catalog supplied IGDB attribution and API-origin signed image URLs. After warming,
all six unsigned image requests returned 403. The internal mapping view omitted display data
and a free-plan key could not access the display search. This is a controlled staging sample.

## D1 read replicas (2026-12-04)

The staging and production D1 primaries both reported Western Europe (`WEUR`), with read
replication disabled. On staging build `f6109bb`, a free-plan key from the Paris Cloudflare
location (CDG) gave these p50 times to first byte over a reused HTTPS connection. Each route
had 15 HTTP 200 samples. Catalog, deal, and offer samples were all application-cache misses.

| GET route                                   | Staging Paris p50 |
| ------------------------------------------- | ----------------: |
| `/v1/plans` (no D1)                         |             24 ms |
| `/v1/deals?limit=36…50`                     |            447 ms |
| `/v1/games/{id}/prices?region=us` (offers)  |             92 ms |
| `/v1/games/{id}`                            |             57 ms |
| `/v1/games/external/steam/{id}` (ID lookup) |             54 ms |
| `/v1/games/{id}/rank`                       |            173 ms |

The regional comparison used isolated Workers placed in Paris (CDG), Ashburn (IAD) and Tokyo
(NRT), verified through Cloudflare's placement header. All three used the same isolated
`WEUR` D1 primary, 160 synthetic games with Steam and GOG offers and rank data, and the same
gateway and handlers as staging. The probes bypassed the application cache in both modes and
used one reused HTTPS connection per region. Timing starts inside the placed Worker and
includes key authentication and admission. Geography here describes Worker execution, since
all three HTTPS connections originated on the same ops server.
The benchmark used the rank handler from `f6109bb`. The rank query optimization merged
independently afterwards. [Rank optimization](https://github.com/TogetherWeOwn/game-data-api/pull/141)

The primary-only runs came first. After enabling replication on the isolated database, each
Worker alternated the original primary binding with one unconstrained D1 session per data
request. Each timing below is the median of 25 successful requests per mode. The same-window
primary samples control for changes in network and gateway timing between runs.

| GET route            | Paris primary → session | Ashburn primary → session | Tokyo primary → session |
| -------------------- | ----------------------: | ------------------------: | ----------------------: |
| Plans (no D1)        |                0 → 0 ms |                  0 → 0 ms |                0 → 0 ms |
| Deals (`limit=50`)   |              21 → 21 ms |              286 → 136 ms |            772 → 271 ms |
| Offers (`region=us`) |              18 → 19 ms |              277 → 121 ms |            752 → 267 ms |
| Game lookup          |                8 → 8 ms |              183 → 107 ms |            501 → 252 ms |
| Steam ID lookup      |                8 → 8 ms |              182 → 113 ms |            486 → 257 ms |
| Game rank            |              56 → 58 ms |              724 → 205 ms |          1,941 → 302 ms |

D1 diagnostics reported the `WEUR` primary for plain reads in all three locations. Unconstrained
sessions served from `ENAM` in Ashburn and `APAC` in Tokyo after propagation. Paris initially
continued to use the `WEUR` primary and showed little timing difference. Ashburn and Tokyo
benefited on every measured data route. Timing includes any primary auth lookup on a cold isolate
and trips to the existing limiter. Cloudflare charges the same for query rows read and written
with replicas enabled. [D1 read replication](https://developers.cloudflare.com/d1/best-practices/read-replication/)

In a follow-up check, all four paired responses per route and location matched after accounting
for `checked_ago_seconds`, which can change between consecutive requests. The deploy helper
successfully disabled and re-enabled replication on the isolated database, including repeated
calls in each mode.

The Worker uses a single session for all catalog, price, offer or ranking queries in an admitted
data request. D1 advances that session's bookmark between queries and enforces sequential
consistency. Each request starts a new session. The API has no cross-request bookmark
contract, and response cache entries carry no session state. The gateway reads account and
key state from the primary when its auth cache misses. Existing writes use the original D1
binding.

### Where production D1 serves keyed reads

Production logs one `d1_serve` event for at most 1 in 100 keyed replica reads
(`src/d1-serve.ts`). The route handler's own D1 results already carry `served_by_primary`,
`served_by_region` and `served_by_colo`, so the log adds no D1 query or write. A sampled
request's `first()` runs as `all()` to expose that metadata. The event holds the build, route
pattern, Worker colo, status, handler milliseconds, the first reporting round trip's serving
location, and counts of D1 round trips and replica round trips. It carries no key, account,
path or query. A response-cache hit makes no D1 read and logs nothing.

Read a completed UTC day with Workers Observability read credentials:

```
node scripts/read-d1-serve.mjs game-data-api-production YYYY-MM-DD
```

The report groups successful sampled reads into deals, offers, games, ids and rank, then splits
each by Cloudflare location: sample count, replica share, handler p50/p95 and the D1 regions
that served them. `single_build` is true only when every event in the day came from one build,
which is what to compare with the December 4 isolated table above. Those values are Worker
handler times from production traffic, not the isolated probes' client timings, so compare the
direction and the rank route per location rather than absolute milliseconds.

## Winter Sale paid-read load test (SALE-LOAD-READY, 2026-12-04)

Cloudflare Workers Analytics reported a peak of **110 production fetches in one UTC minute**
(15:18 UTC, December 4), using one-minute buckets from December 3 at 20:00 UTC through
December 4 at 18:28 UTC. This includes public fetches, giving the paid-read mix a conservative
target of **1,100 requests/minute (18.3 requests/s)**. All load went to
`ts-game-data-api-saleload-api.5150.workers.dev`, using its own D1, R2, queue, KV and Durable
Objects. Its initial build was the exact `f6109bb` commit.
[Isolated baseline deploy](https://github.com/TogetherWeOwn/game-data-api/actions/runs/47399000263)

The same synthetic fixture held 2,500 games, 20,000 price offers across six stores and two
regions, 363,200 historical price changes and 250 Global rankings. Each three-minute run paced
3,300 requests independently of response completion through eight synthetic Pro accounts. The mix
was 15% each deals, offers, history and multi-game batches, 10% single-store batches, and 5%
each of the six MCP tools. Three of every four requests per route drew from the same small pool
of popular inputs. The fourth rotated inputs and exercised 100-item pages/batches where
supported. The other batch sizes were 25 IDs. The runner verified response contents and counted
MCP tool errors separately from HTTP status. Client timings cover full response bodies and
include network transit from the ops server through AMS, CDG and occasional LHR Cloudflare
locations. The isolated Worker ran without collector activity or an Analytics Engine binding.

### Results at 1,100 requests/minute

The baseline ran at 18:38 UTC and the candidate `660487c` ran at 18:53 UTC. The client sent
all 3,300 scheduled requests in each run. The baseline returned 3,300 valid results. The
candidate returned 3,299 and one HTTP 503 `limiter_unavailable` from gateway admission
with `Retry-After: 1`. Latency percentiles use validated responses.
Both runs had zero HTTP 429 responses, client timeouts or MCP tool errors.
[Candidate deploy](https://github.com/TogetherWeOwn/game-data-api/actions/runs/47401232053)

| Read                                | Requests per run | Before p50 / p95 | After p50 / p95 |
| ----------------------------------- | ---------------: | ---------------: | --------------: |
| `GET /v1/deals`                     |              495 |      82 / 601 ms |     42 / 471 ms |
| `GET /v1/games/{id}/prices`         |              495 |      60 / 623 ms |     38 / 426 ms |
| `GET /v1/prices/steam/{id}/history` |              495 |      64 / 270 ms |     33 / 226 ms |
| `POST /v1/games/prices`             |              495 |     368 / 810 ms |     44 / 726 ms |
| `GET /v1/prices/steam?ids=…`        |              330 |      64 / 431 ms |     44 / 315 ms |
| `current_prices` (MCP)              |              165 |      56 / 471 ms |     45 / 397 ms |
| `price_history` (MCP)               |              165 |     168 / 318 ms |    142 / 263 ms |
| `search_deals` (MCP)                |              165 |      56 / 515 ms |     53 / 432 ms |
| `game_mappings` (MCP)               |              165 |     160 / 313 ms |    131 / 262 ms |
| `global_ranks` (MCP)                |              165 |     377 / 542 ms |    348 / 461 ms |
| `global_trends` (MCP)               |              165 |     379 / 517 ms |    357 / 486 ms |
| All reads                           |            3,300 |     172 / 581 ms |    123 / 455 ms |

Cloudflare's adaptive D1 analytics estimated **4.59 million → 2.45 million rows read**
(46% fewer) and **17,489 → 10,936 statements** (37% fewer). Worker CPU p95 went from
25.8 to 18.5 ms. The two most expensive query families in the baseline were offer hydration
and the bounded history reads behind price lows.

The fix caches multi-game batches after quota admission, keyed by region and normalized
IDs in request order. Of 372 requests for 25-game batches in the candidate run, 326 hit
cache (180 isolate, 146 edge) and 46 missed. All 123 requests for 100-game batches missed.
Those responses were about 526 kB, above the cache cutoff. The baseline sent every multi-game
batch to D1.

Five sequential calls per shape, using different Pro keys with identical inputs, measured the
following cache hits. The five-call probe was repeated after an HTTP 503 interrupted the first
candidate probe. All 30 calls in the repeat returned valid data.

| Shape              | Approximate response | Before hits | After hits |
| ------------------ | -------------------: | ----------: | ---------: |
| 50 deals           |                50 kB |         4/5 |        4/5 |
| 100 deals          |               100 kB |         0/5 |        4/5 |
| 25-game batch      |               132 kB |         0/5 |        4/5 |
| 100-game batch     |               527 kB |         0/5 |        0/5 |
| 25-ID Steam batch  |                22 kB |         4/5 |        4/5 |
| 100-ID Steam batch |                86 kB |         0/5 |        4/5 |

A 90-second headroom run at **2,200 requests/minute (36.7 requests/s)** returned all 3,300
expected results on each build with zero 5xx, throttles, tool errors or client drops. Overall
p50 / p95 went from 144 / 529 ms to 76 / 442 ms. This was a shorter run of the same read mix.

An earlier candidate attempt was excluded from the paired comparison. The load driver fell
61 seconds behind its schedule and tried to catch up in a burst, causing 908 client-side
drops and HTTP/transport errors. The valid rerun aborted on a schedule stall over 500 ms and
observed a maximum delay of 10 ms.

In each limiter probe, one Starter key sent 450 requests in a UTC minute, alternating
between REST deals and MCP current prices. Both builds admitted exactly 300 and returned
150 HTTP 429 responses with `rate_limited` and a `Retry-After` header. A separate baseline
probe with five monthly units left admitted five requests and returned five HTTP 429
`quota_exceeded` responses with the monthly reset delay. One transient limiter 503 occurred
in the paired candidate load run. The limiter probe and the higher-rate run did not
reproduce it.

### Operating limits

- Use 1,100 requests/minute as the tested aggregate planning rate for this read mix. Production
  also runs store refresh and catalog jobs against D1. Changes in write activity, response size,
  cache locality or traffic mix can move the latency and capacity observed here.
- Pace REST and MCP together against the per-key minute window and the account's UTC monthly
  quota. Starter allows 300/minute and 250,000/month. Pro allows 1,200/minute and
  2,000,000/month. Business allows 3,000/minute and 10,000,000/month. These are service plan
  limits. Each admitted call spends one unit, including a cached batch or MCP tool call.
  Respect `Retry-After` on HTTP 429. A minute limit resets at the next UTC minute, and an exhausted
  account quota resets on the first day of the next UTC month.
- For sale polling, use one region, up to 25 IDs per batch and deals pages of 50. Use the same
  filters and ordered IDs when polling the same view to reuse a cache entry. Both batch routes
  accept up to 100 distinct IDs. Multi-game batches also cap the response at 3,000 offers per
  region. Use the returned cursors to continue deals and history pages. The sale mix tested
  history pages of 50 and 100 observations per product.
- Successful cache entries live for up to 60 seconds and expire at the earliest applicable
  price freshness or sale deadline. Requests with some stale offers can bypass reuse. The cache
  admits JSON bodies of up to 256 Ki UTF-16 code units and caps per-isolate storage at 128 entries
  and 8 Mi code units including keys. Heavy 100-game reads can exceed the response-size cutoff.

### December 5 follow-up

The local Worker at `fdadde4` served **1,650 of 1,650 valid responses at 1,100 requests/minute**
over 90 seconds. Overall p50 / p95 was **2.7 / 15.1 ms**, with **0.0% errors** and no 429s,
5xx responses, timeouts or invalid payloads. The driver stayed within 21 ms of its schedule.
These are full-body timings from Miniflare with local D1. The fixture held 100,000 catalog games,
15,000 US offers across six stores and 675,000 price changes. The six routes had equal traffic.
Three out of four requests per route reused a small pool of inputs. The rest rotated inputs,
including 100-deal pages and 100-ID price batches. Five routes used synthetic Pro accounts. Catalog
name search used a synthetic internal display account, and a separate Pro probe got the expected 403. Paid users can filter `/v1/deals` without the internal display entitlement.

| Route                               | Valid / sent | Errors | p95, all inputs | p95, rotating inputs |
| ----------------------------------- | -----------: | -----: | --------------: | -------------------: |
| `GET /v1/deals`                     |    275 / 275 |     0% |         20.1 ms |              29.2 ms |
| `GET /v1/games/{id}/prices`         |    275 / 275 |     0% |         11.1 ms |              17.5 ms |
| `GET /v1/prices/steam/{id}/history` |    275 / 275 |     0% |          9.3 ms |              14.0 ms |
| `POST /v1/games/prices`             |    275 / 275 |     0% |         23.6 ms |              32.2 ms |
| `GET /v1/prices/steam?ids=…`        |    275 / 275 |     0% |         16.7 ms |              21.7 ms |
| `GET /v1/games?q=…` (internal)      |    275 / 275 |     0% |          9.2 ms |              22.8 ms |

The isolated workers.dev deployment of the same commit passed eight content checks per route
and the Pro search denial. Its fixture added 40 games, 40 US prices and 120 changes. D1 reported
980 rows written, including account setup. Teardown deleted all eight isolated resources, and
workers.dev health returned 404 afterward. Sale-scale traffic ran on local D1.
[Deploy](https://github.com/TogetherWeOwn/game-data-api/actions/runs/47477578838) ·
[Teardown](https://github.com/TogetherWeOwn/game-data-api/actions/runs/47478017658)

The 100-game price batch had the highest p95. All 68 rotating 100-game calls missed cache.
The response was about 525 kB for 600 offers. A six-call replay of identical inputs through
different Pro keys confirmed that the 25-game shape hit cache five times and the 100-game
shape missed all six times. In the 68 rotating calls, current-offer hydration used 171 of
227 ms of reported SQL time and read about 2,406 rows per call. Catalog ID and alias resolution
read 3,102 rows per call. The same calls performed no rolling-low history reads. Across the
whole load mix, rolling lows in deals, single-game offers and Steam batches accounted for the
largest query family by rows read (756,982).

For 100 Steam IDs, `EXPLAIN QUERY PLAN` showed that the current read already seeks the
price and first-observation primary keys and the partial unsellable-history index. An explicit
join from the requested IDs and region returned identical rows and read 400 instead of 401.
It added a temporary sort.

1. Time current-offer hydration, catalog resolution and response serialization separately at
   25 and 100 IDs. Test a narrower current-price projection and skip the slug lookup where
   stores use ID-based URLs. Preserve the existing sellability and historical-low checks,
   and include cases with merged IDs, hidden observations and stale prices.
2. Keep the existing response fields, request order, metering and cache deadlines. Compare
   response parity and the 100-game p95 in three paired local runs at 1,100 requests/minute.
   The proposed acceptance bar is at least 20% lower median p95 across runs, zero unexpected
   errors, and no increase in D1 rows read. Measure current-offer hydration and catalog
   resolution separately to confirm where the gain comes from.
3. Ship the qualifying change in one PR. Run the exact head through the bounded workers.dev
   fixture and remove the site. Watch paid-read latency, errors and D1 usage through the
   first scheduled cycle.

## GOG US HOT pricing pilot

Use the protected deploy to set `GOG_US_HOT_PILOT_DAY` to one confirmed non-sale date in UTC.
Verify the window against GOG's official sale announcements before choosing the date. This is a
manual check because the seeded `price_sale_event` calendar currently covers Steam only.
The exact build must be live before 18:07 UTC on the preceding day. From 18:07 through 23:07 UTC,
six same-build hourly canaries must pass before any game sweep can be replaced. The setting expires
at the end of the pilot day. The Worker also rejects any overlapping GOG US or store-wide sale that
has been registered in `price_sale_event`.

During the pilot, GOG US uses one official trending game discovery page and one official batch
request every four hours. The batch covers at most 100 tracked game IDs. A quote confirms freshness
only when both feeds agree with the stored USD price. Existing discount and sale-end evidence stays
attached to the price. The 12:07 UTC US game sweep is the only candidate for replacement. When the
pilot is eligible, the 06:07 US game sweep is delayed to 07:07. Both the 08:07 HOT read and the noon
HOT read must verify complete morning game coverage. The usual noon sweep runs if the 08:07 read fails
or goes missing. The next hourly tick restores the noon sweep if the replacement
has failed or gone missing, subject to normal store back-off. The usual 18:07 game sweep leaves one
hour for queue and fetch variation against the 12-hour freshness ceiling. DLC and pack sweeps run
every six hours.

Measure a full control UTC day on the same build with the usual four GOG US game sweeps before the
warm-up. Count the `gog_us_price_fetch` events for game listing, canary and HOT requests. Charge
the five incremental warm-up canaries to the pilot and include retries and recovery calls. Keep
the UTC windows, build SHA, measured page count and scheduled sweep times with the count. At 67
listing pages per sweep, the fixture budget is 276 control calls and 231 pilot calls, including
warm-up overhead. At least 58 pages per sweep are needed to reach 15% under this budget. Two extra
two-request canaries at 67 pages bring the projected saving below 15%.

Compare GOG US `price_refresh_day` D1 price, check and bookkeeping writes for both days. Use D1
query analytics to include lease and dispatch writes. After each full sweep, capture the eligible
tracked game denominator, the priced count and the maximum per-game gap from full game page
confirmation timestamps. Require at least 15% fewer calls, no increase in writes or missing-price
rate, a measured cold gap of at most 12 hours and all six warm-up passes. Abandon the result if a
window is incomplete or a recovery sweep runs. To stop an active pilot, use the protected deploy
with the setting absent or `off`. The next tick restores a skipped noon sweep when it is still due.

## Conditional GET hit rate (OPT-CHANGE-DETECT-HITRATE, 2026-12-05)

`scripts/read-change-detect.mjs` is a read-only readout. It reads the daily confirmation records and
the validator objects (`raw/validators/v1/<store>/`) from R2 with a read-only R2 token, and
optionally the saved JSON of `GET /v1/prices/status?days=N`:

```sh
CF_ACCOUNT_ID=... CF_R2_TOKEN=... node scripts/read-change-detect.mjs production 2026-12-05 \
  --sample 100 [--min-reads 20] [--status prices-status.json]
```

A confirmation holds only the first read of each scope each UTC day, and that read follows the
24 hour forced full read, so its `notModifiedReads` under-reports. Steam shows 0 of 100 sampled
confirmations with a 304, yet its validator objects have a median age of 10.1 h (p90 19.1 h), so
reads kept revalidating for hours. A record from before the field existed reads as unknown, not
zero. Migration 0049 adds a per-day `not_modified_reads` counter to `price_refresh_day`, reported as
`notModifiedReads` next to `storeCalls` in `/v1/prices/status`. It rides the existing counter upsert,
so it adds no D1 rows written. A failed refresh also adds the 304s that answered its
validators, but only when that counter write records the failure. When an attempt stops on an unexpected
error, or the counter write at the end of the queue batch fails, its calls, 304s and failure are all lost.
A product page read that a newer read has replaced adds nothing either.

Every count in the readout is a lower bound, in `atLeast`. An attempt that ends before its counter write,
on a D1 outage or an unexpected parser error, records neither its calls, its 304s nor a failure. D1 and R2
can then hold exactly what a clean day leaves. The readout therefore gives no total, share, full-read
count, bytes avoided or zero: those fields are null and `worstThree` is empty.

An exact zero needs a record of every attempt, made before its request and kept outside D1, with the
outcome of each, for the whole day. Nothing stored today gives one. The `price_get_not_modified` line in
Workers Logs can add a 304 that D1 lost, but it is missing when the stored body cannot be read, so its
absence proves nothing.

The migration gave every older row a 0, which the status file cannot tell from a recorded zero. Production
and staging both started counting during December 5, so December 6 is the first full day (`first304Day` in
the report). Before it, a 0 in the status file is ignored, and only a 304 it recorded counts. A 0 in
`atLeast` means that the counters or the sampled first reads recorded none, not that there was none. To set
the day for another environment, use its deploy log, not the commit date: find when the migration was
applied and the new Worker passed its health check, take the next UTC day, and check that no later deploy
or rollback removed the counter.

`counters` says what is known about the day's counters. Save the status file after the day is archived.
`uncountedChanges` decides it:

- `0` is `reconciled`: every archived price change was counted.
- `null` also covers a day that was never compared. It is `no_gap_recorded` only if a `freshness` time in
  the file is later than the archive marker, and the marker holds no more changes than the file counted.
- An absent field was not compared. Save the file again from a current deployment.
- Any other value is a known loss.

Stores with a known loss, or whose confirmations show more than their counters, are labeled
`counters_incomplete`. Stores that were not compared are `counters_unverified`. These two labels come before
any other. The rest are `304_count_unknown` unless a label below applies.
`failures` shows the recorded failures, and 0 does not prove that none happened.

The report lists only stores that have history in R2, from any day. A store that is only in the status file is
in neither `stores` nor `notRanked`. `storesNote` names the ones with a status row for that day.

`notRanked` lists every store in the report with no 304 on record. Any of them may have had one.
`meetsMinReads` is true when the recorded reads reach `--min-reads`, and otherwise null, because unrecorded
reads could reach it. `no_reads_recorded` does not prove that there were no reads.
`home_line_no_conditional_get` means every listed confirmation was read and came from the home line.
`no_validators_returned` means the bucket holds no validators now, which does not prove that it held none that
day. A known 304 overrides both of the last two labels.

### Dec 5 readout (production, first-read sample, 100 records per store)

| Store      | Confirmed units | Validators in R2                      | What the store sends                                                           | 304 possible                                                             |
| ---------- | --------------: | ------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| ea         |           2,300 | none                                  | strong `ETag` (unquoted), `max-age=600`; ignores `If-None-Match` in every form | no, 200 every time                                                       |
| xbox       |           1,361 | none                                  | `Cache-Control: no-store, no-cache`, no `ETag` or `Last-Modified`              | no                                                                       |
| gog        |             796 | none                                  | `Cache-Control: no-cache, private`, no validators                              | no                                                                       |
| steam      |             831 | 1,814 (`Last-Modified`), median 16 KB | `Last-Modified` on the hour                                                    | yes; sample 0 of 100 is the bias above                                   |
| psn        |             434 | none                                  | `ETag` but `no-store` and `Set-Cookie`; bodies 0.4-1 KB                        | blocked by a rule we keep, nothing to save                               |
| 2game      |             384 | none                                  | `307`, `private, no-store`                                                     | no                                                                       |
| planetplay |             167 | 173 (`ETag`), median 590 KB           | weak `ETag` that changes between identical-size reads (array order varies)     | works on back-to-back reads; validators are rewritten at every 3 h sweep |

The sample shows no 304 for **ea, xbox and gog**, and none of them has a validator in R2. It is not a
ranking or a full count. None is blocked by a `Vary` or `Cache-Control` rule we can honour. Xbox and GOG
send no validators, and EA answers every conditional request with a 200. The 24 hour forced full read is
not the cause for any of them, so no store change is made. PlanetPlay reads large pages (about 590 KB per page,
173 pages every 3 h) and this cannot be fixed on our side. The Xbox `ms-documentversions` header is a
possible change signal for a later design.

## Workers Logs and Traces volume (OBS-LOGS-TRACES-LIVE-VOLUME, 2026-12-05)

The partial window 09:00 to 21:45 UTC on December 5 on production, under #168's sampling, gives **1.07 GB/day, 32.06 GB and $8.76 per
30 days** at marginal rates, inside the $1.45–$13.00 range. Spans are 96% of the bytes and queue
consumers drive most of them. One HTTP request retains about 28 KB, or $7.66 per million requests.
Sustaining the 1,100 requests/minute planning rate for Dec 17–20 projects to about $50 and the
2,200/minute headroom rate to about $98, 1–2% of the $5,000/month cost story. Billable Usage has no
completed day on this setting yet, and the read-only token cannot read billing. The full readout
and method are in [Worker observability](worker-observability.md#production-readout-under-168-partial-window).

### Link confirmations

A page that agrees with the stored links and reviews writes one `reseller_link_confirmed` row for each
chunk of up to 400 products (`src/catalog/listing-links.ts`). An older read of those products is then
ignored. The row is deleted once the same store confirms a chunk read more than a day later. An
unchanged chunk so costs one row when it is read and one when that row expires, two amortized.

The protection lasts as long as the row, not for a fixed time. A read older than an expired row can
still be applied if its product was neither confirmed nor changed since. The order is also only as
good as the read times. The relay stamps every page but eShop's when it arrives, so a page held up on
the way counts as new. Confirmations do not cover that.

A 2Game link is dated by the redirect its slug came from. The redirect is read again after 30 days,
and `store_product_slug` keeps the time of that read even when the slug is the same, so an older
redirect cannot replace it. Once the confirmation row expires, the next sweep moves the time to the
product's `reseller_link_judged` row, once. Sweeps between those reads write nothing.

Overlapping redirect reads are ordered when they commit. A 404 drops the slug and the link in one
transaction, and drops neither if a newer read has stored a slug. A slug changes the link only while
it is still the stored one. The time until the next read, 30 days after a slug and 7 after anything
else, also follows the newest read.

#### Rows written for links

`node scripts/benchmark-link-confirmations.mjs` runs this version, #337 and the per-product
confirmations before it on the same synthetic reads in local Miniflare D1. It counts
`meta.rows_written`, which includes index rows, for the link statements only. The table has the
second day of hourly sweeps, 240 pages of one chunk each, when rows expire as fast as they are added.

| 240 pages of GMG products               | Per product |  #337 | One row per chunk |
| --------------------------------------- | ----------: | ----: | ----------------: |
| Unchanged, 24 a page                    |       5,760 |     0 |               480 |
| Unchanged, 96 a page                    |      23,040 |     0 |               480 |
| Unchanged, 400 a page                   |      96,000 |     0 |               480 |
| 96 a page, 1% changed                   |      23,516 |   716 |             1,196 |
| 96 a page, 1% changed, 5% of pages late |      22,730 | 1,192 |             1,145 |

In the last scenario 29 of all 500 pages, from both days and the first sweep, arrived late. They undid
262 newer readings with #337, and none with the other two.

#### Rows written by the whole path

`node scripts/benchmark-link-paths.mjs` counts every row the real path writes: prices, checks, slugs,
leases and links. The 2Game store lists 16 more products a day up to 480, so days 30 to 59 read each
redirect again once and include the expiry of those reads.

| Whole path                                             | Per product |  #337 | One row per chunk |
| ------------------------------------------------------ | ----------: | ----: | ----------------: |
| GMG, 24 unchanged refreshes of one recorded page       |         624 |    48 |                96 |
| 2Game, 480 unchanged redirects read again, 30 days     |         960 |   960 |             1,945 |
| 2Game, the same with 5% renamed                        |       1,056 | 1,056 |             1,994 |
| 2Game, 200 cached pages with no redirect or expiry due |           0 |     0 |                 0 |

A 2Game redirect read again so costs about four rows, two of them leases, where it cost two.

#### Rows read

The same two scripts count `meta.rows_read`. "Before" is the commit this change was built on, passed as
the first argument. A written row costs as much as 1,000 read rows.

| Reads                                                       |  Before | One row per chunk |
| ----------------------------------------------------------- | ------: | ----------------: |
| Links of one unchanged GMG page, 24 products                |     313 |               385 |
| Links of one unchanged GMG page, 96 products                |   1,243 |             1,459 |
| Links of one unchanged GMG page, 400 products               |   5,171 |             5,995 |
| Links of one GMG page of 96, 1% changed, 5% of pages late   |   1,244 |             2,244 |
| Whole path, 24 unchanged refreshes of one recorded GMG page |  10,728 |            12,384 |
| Whole path, 480 2Game redirects read again over 30 days     | 680,970 |         1,047,060 |
| Whole path, 28 days of cached 2Game sweeps after a burst    | 622,664 |         2,379,104 |

A page reads every kept confirmation newer than its oldest read. For a 2Game page that is the oldest stored
slug, up to 30 days back. In the last row all 480 redirects were read again within three days, and nothing
newer let those confirmations expire. A late page also reads all confirmations since. With 4,800 of them, a
day of a large store, a page 23 hours late read 889,347 rows in about 140 ms.
