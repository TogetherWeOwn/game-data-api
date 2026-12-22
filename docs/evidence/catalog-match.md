# Faster catalog matching, measured for #386

Measured on December 22, 2026 with synthetic data. Nothing here runs in production.

**Result: a miss.** No prototype makes catalog matching 10 times faster in every case of the claim. Measured limits show that no matcher that asks D1 about a page can. Every prototype linked the same games as today's matcher.

- **Speed.** One D1 statement in place of 4 to 9 trips makes a warm match 1.51, 3.59 and 5.02 times faster with 0, 5 and 40 ms added to each trip. Cold it is 1.11, 1.38 and 2.59 times.
- **Bound.** A stub that makes one trip, looks the listings up and decides nothing is 4.31 to 6.31 times faster warm. A real matcher has to do that and more.
- **Memory.** A copy of the catalog in the Worker is 12 and 27 times faster warm with 5 and 40 ms, and 3.61 times without a delay. The first page in a new process takes 5 to 10 times longer than today, because it loads the whole catalog.
- **Identity.** All prototypes gave today's answer for 155,400 listings, 56,000 odd products and 85 cases labeled by hand. That includes today's mistakes.
- **Costs.** One statement uses about 20% less CPU for the whole link step and reads 10% more D1 rows. The new index adds 9.7% to the database file. The copy in memory makes the next link after a catalog import 24 times slower.

Matching runs in queue jobs after a store page is read. No API request waits for it, so a player would not see a faster response from any of this.

## What was compared

The matcher is `resolveCatalogMatches` in [`catalog-map.ts`](../../src/stores/catalog-map.ts), called through `linkResellerProducts` and `linkStoreProducts`. The benchmark bundles those linkers unchanged and swaps only the matcher.

| Option        | How it collects the evidence                                                                          |
| ------------- | ----------------------------------------------------------------------------------------------------- |
| `base`        | The matcher of `main` at `7dc07bd8`, with 4 to 9 D1 trips a page                                      |
| `control`     | A second copy of `base`. Its distance from `base` is the noise                                        |
| `batch`       | One D1 statement for ids, names, slugs, title variants, merges and platforms                          |
| `batch-index` | The same through an index on name, merge and id that replaces `games_search_name_all`                 |
| `memory`      | The whole catalog in the Worker. A version fails the publish batch when an import changed the catalog |

Three stubs show limits. They are not matchers.

| Stub    | What it does                                                                        |
| ------- | ----------------------------------------------------------------------------------- |
| `floor` | One trip that seeks each listing's Steam id or title once, through a covering index |
| `trip`  | One trip that looks up one name                                                     |
| `free`  | Gives back the answer `src/` gave before, so matching costs nothing                 |

The prototypes are in [`catalog-match-prototypes.mjs`](../../scripts/catalog-match-prototypes.mjs). No file under `src/` or `migrations/` changed.

## Time

The claim is about the sum of six kinds of page, 1,110 listings together. The [plan](catalog-match/plan.md) describes them. Each cell is the median of seven seeds, with the lowest and highest in brackets. A time is the request minus an empty request to the same process, up to the point where the links are written.

Milliseconds for the six pages:

| Option        |         Warm, +0 ms |         Warm, +5 ms |           Warm, +40 ms |            Cold, +0 ms |            Cold, +5 ms |             Cold, +40 ms |
| ------------- | ------------------: | ------------------: | ---------------------: | ---------------------: | ---------------------: | -----------------------: |
| `base`        | 50.5 (39.7 to 85.2) |    335 (298 to 353) | 1,688 (1,672 to 1,724) |       701 (624 to 787) |     998 (870 to 1,129) |   2,301 (2,281 to 2,734) |
| `batch`       | 35.8 (27.7 to 52.4) | 93.5 (79.6 to 97.4) |       340 (333 to 343) |       612 (566 to 706) |       678 (639 to 788) |       907 (842 to 1,075) |
| `batch-index` | 36.3 (26.9 to 49.6) | 94.2 (77.2 to 94.4) |       338 (330 to 342) |       634 (578 to 728) |       679 (594 to 756) |       898 (860 to 1,026) |
| `memory`      | 15.1 (11.7 to 21.7) | 27.5 (21.1 to 28.9) |    62.9 (57.9 to 63.7) | 7,033 (6,269 to 8,725) | 7,592 (6,671 to 9,421) | 11,194 (9,660 to 12,528) |

Times faster than `base`, worked out inside each seed:

| Option        |         Warm, +0 ms |            Warm, +5 ms |           Warm, +40 ms |          Cold, +0 ms |         Cold, +5 ms |        Cold, +40 ms |
| ------------- | ------------------: | ---------------------: | ---------------------: | -------------------: | ------------------: | ------------------: |
| `control`     | 1.00 (0.94 to 1.04) |    1.00 (0.98 to 1.02) |    1.00 (1.00 to 1.00) |  1.01 (0.90 to 1.18) | 0.98 (0.88 to 1.15) | 1.02 (0.98 to 1.04) |
| `batch`       | 1.51 (1.41 to 1.63) |    3.59 (3.54 to 3.74) |    5.02 (4.89 to 5.07) |  1.11 (1.02 to 1.17) | 1.38 (1.30 to 1.62) | 2.59 (2.43 to 2.71) |
| `batch-index` | 1.51 (1.39 to 1.72) |    3.70 (3.55 to 3.86) |    5.05 (4.95 to 5.11) |  1.08 (1.01 to 1.14) | 1.53 (1.30 to 1.57) | 2.61 (2.31 to 2.77) |
| `memory`      | 3.61 (3.27 to 3.93) | 12.32 (11.65 to 14.10) | 27.40 (26.28 to 28.91) |  0.10 (0.08 to 0.11) | 0.13 (0.11 to 0.13) | 0.21 (0.19 to 0.24) |
| `floor`       | 4.31 (3.85 to 4.43) |    5.89 (5.80 to 6.06) |    6.31 (6.23 to 6.42) |  3.09 (2.83 to 3.60) | 3.76 (2.46 to 4.06) | 4.92 (4.64 to 5.48) |
| `trip`        | 7.05 (6.37 to 7.39) |    6.50 (6.35 to 6.63) |    6.45 (6.36 to 6.55) | 8.16 (7.20 to 10.17) | 7.50 (5.50 to 8.29) | 6.82 (6.13 to 7.34) |

The rule asks for at least 10 in all six columns. It calls a miss when the bound rules 10 out, or when the highest run is under 10 in any column. `batch` and `batch-index` are under 10 in every column and every seed. `memory` is under 10 in four columns.

### Latency of one warm page, no delay added

p50 / p95 / p99 in ms, 280 requests a cell.

| Option        |         `ids`, 400 |      `titles`, 400 |       `exact`, 90 |      `store`, 100 |     `small`, 20 |       `hard`, 100 |
| ------------- | -----------------: | -----------------: | ----------------: | ----------------: | --------------: | ----------------: |
| `base`        | 13.3 / 23.6 / 31.6 | 18.7 / 31.3 / 33.6 | 6.2 / 11.5 / 16.7 | 6.8 / 11.0 / 12.2 | 3.5 / 6.2 / 8.8 | 7.7 / 13.9 / 18.8 |
| `control`     | 13.5 / 24.1 / 34.4 | 19.2 / 31.1 / 35.8 | 6.3 / 11.5 / 15.9 | 6.8 / 12.1 / 13.1 | 3.5 / 6.3 / 9.2 | 7.8 / 13.0 / 19.2 |
| `batch`       | 11.7 / 18.1 / 23.5 | 10.9 / 15.7 / 16.9 |   3.7 / 5.7 / 6.3 |   5.1 / 7.8 / 8.8 | 2.0 / 3.3 / 3.8 |   4.6 / 6.9 / 7.9 |
| `batch-index` | 11.7 / 17.5 / 19.0 | 10.7 / 15.5 / 16.5 |   3.6 / 5.4 / 5.8 |   4.8 / 7.8 / 8.3 | 2.0 / 3.5 / 3.8 |   4.4 / 7.0 / 7.8 |
| `memory`      |    3.9 / 5.5 / 6.2 |    4.4 / 6.2 / 6.9 |   1.5 / 2.5 / 3.8 |   4.0 / 6.1 / 6.8 | 0.8 / 1.5 / 1.7 |   1.9 / 2.9 / 3.5 |

### Work of one warm page

D1 trips / D1 rows read / CPU ms.

| Option        |            `ids` |         `titles` |         `exact` |       `store` |         `small` |          `hard` |
| ------------- | ---------------: | ---------------: | --------------: | ------------: | --------------: | --------------: |
| `base`        | 9 / 3,271 / 13.7 | 7 / 6,337 / 19.5 | 5 / 1,055 / 7.0 | 6 / 972 / 6.8 | 4.5 / 231 / 3.7 | 7 / 1,409 / 8.1 |
| `batch`       | 1 / 6,915 / 12.9 | 1 / 5,612 / 11.1 |   1 / 926 / 3.9 | 2 / 933 / 5.0 |   1 / 202 / 2.1 | 1 / 1,318 / 4.5 |
| `batch-index` | 1 / 6,915 / 12.7 | 1 / 5,612 / 11.6 |   1 / 926 / 3.8 | 2 / 878 / 4.7 |   1 / 202 / 2.0 | 1 / 1,318 / 4.5 |
| `memory`      |      0 / 0 / 3.6 |      0 / 0 / 4.2 |     0 / 0 / 1.5 | 1 / 480 / 3.8 |     0 / 0 / 0.7 |     0 / 0 / 1.7 |

`batch` asks for the names of every listing up front. Today's matcher skips the names of listings whose store id it found, so `batch` reads twice the rows on `ids`.

## Why 10 times is out of reach

Today's matcher makes 6.42 trips a page on average. A matcher that asks D1 makes at least one.

- **With a delay, trips decide.** At 40 ms nearly all the time is waiting. Going from 6.42 waits to 1 gives about 6.4 times. The `trip` stub measured 6.45, and no run passed 6.55.
- **Without a delay, the lookup decides.** `floor` still sends the keys, seeks them and reads them back. That leaves 4.31 times, and no run passed 4.43.
- **Without D1, the linkers decide.** With `free` the match costs nothing, and the page is 8.23 times faster (7.87 to 8.95, five seeds). The linkers' own work is left, and the slug lookup that `linkStoreProducts` makes before it calls the matcher. No change to the matcher alone reaches 10 there.
- **Cold.** A new process reads the catalog from disk. `floor` was between 2.46 and 5.48 times faster. A matcher that uses memory when warm and D1 when cold still meets this limit.

The bound of the plan is the larger of `T`, the trips of `base`, and `S / s`, the local time of `base` over that of `floor`. It is under 10 warm and cold.

| State |                 `T` |             `S / s` |    Bound |
| ----- | ------------------: | ------------------: | -------: |
| Warm  | 6.42 (6.38 to 6.46) | 4.31 (3.85 to 4.43) | **6.42** |
| Cold  | 6.42 (6.38 to 6.46) | 3.09 (2.83 to 3.60) | **6.42** |

A matcher could also skip the lookups, for example by storing the last answer for a page. It would still make one trip to see that nothing changed. `trip` is the limit for that, and it stayed under 10 in every seed in five of the six columns.

The plan named only the `floor` bound. I added `trip` after a first trial run and `free` after seeing the result of `memory`. `trip` is the looser limit. It passed 10 once, in a cold run without a delay (10.17), and on some single kinds of page, such as 13.3 times on `titles`.

## Identity

The labels never come from the matcher. A script picks a release first and then writes the listing for it. The 85 cases labeled by hand were written by the agent that ran this experiment, before any prototype, with a reason for each. No person has reviewed them.

- **False match.** Linked to a game that is not the release on sale.
- **Missed match.** The catalog has the release and the listing says enough, but there is no link.
- **Held.** The listing does not say enough, and there is no link. This is right.

`base`, `batch`, `batch-index` and `memory` have the same counts in every row.

| Listings, seven seeds                                            |       Right |     False |    Missed |      Held |
| ---------------------------------------------------------------- | ----------: | --------: | --------: | --------: |
| Exact title, or with a trademark sign, dash or platform tag      |      87,630 |         0 |         0 |         0 |
| Remaster and original as two games, or a remaster not in catalog |      12,129 |         0 |         0 |         0 |
| Edition sold under its game, or with its own catalog entry       |      18,481 |         0 |         0 |         0 |
| Edition with its own entry, written without the colon            |       1,017 |       518 |         0 |         0 |
| Bundles and collections                                          |       7,458 |         0 |         0 |         0 |
| Season passes and soundtracks                                    |       8,740 |         0 |         0 |         0 |
| Namesake on another platform                                     |       3,606 |         0 |         0 |         0 |
| Namesakes that title and platform cannot tell apart              |         804 |         0 |         0 |     4,083 |
| New game with the name of an older one, not in catalog           |           0 |     1,565 |         0 |         0 |
| Region in the title, such as (EU) or (ROW)                       |         501 |         0 |     2,297 |         0 |
| Game not in catalog                                              |       6,571 |         0 |         0 |         0 |
| **All 155,400**                                                  | **146,937** | **2,083** | **2,297** | **4,083** |

The 85 cases labeled by hand gave 68 right, 5 false, 7 missed and 5 held for each of the four.

| Group    | Right | False | Missed | Held | What goes wrong today                                                    |
| -------- | ----: | ----: | -----: | ---: | ------------------------------------------------------------------------ |
| Exact    |    10 |     0 |      1 |    0 | A 2 where the catalog has II                                             |
| Namesake |     7 |     1 |      1 |    5 | A reused name. A year in the title is not read                           |
| Remaster |    14 |     0 |      2 |    0 | A dash or no punctuation, from a store with exact titles                 |
| Edition  |    10 |     2 |      0 |    0 | An own edition written without the colon. A `+` that is lost in the slug |
| Bundle   |    10 |     1 |      0 |    0 | A two-game pack filed as a game, with the Steam id of its first game     |
| Region   |     4 |     0 |      3 |    0 | EU and ROW tags, and a Japanese edition name                             |
| Platform |     6 |     1 |      0 |    0 | A new PC game with the name of a DS game                                 |
| Missing  |     7 |     0 |      0 |    0 | Nothing                                                                  |

These mistakes exist on `main` today. This experiment does not change them. [`label-results.jsonl`](catalog-match/label-results.jsonl) lists each one.

Other checks, the same for all four on seeds 1 to 7:

- **Odd hints.** 56,000 products with clashing ids, several titles, merge chains past 32 steps, merge loops, cut slugs and empty titles gave the same game, method and candidates.
- **Errors.** Each D1 trip was made to fail once. The link step rejected every time and published nothing.
- **Changed catalog.** 400 games were renamed or got a namesake while the Workers ran. The links and review rows were then the same.
- **The comparison can fail.** I broke `batch` in four ways on seed 1: guess when a platform is unknown, try the edition before the cleaned title, ignore merges, and use slugs for exact titles. Each one gave differences.
- **Privacy.** No prototype logs a title or stores one in a new table. The only new table holds one version number.

## Costs outside the match

Seven seeds, no delay added. A ratio is to `base` in the same seed. The link step is the whole of it, with the publish batch.

| Work                    | Measure |  `base` |           `control` |             `batch` |       `batch-index` |               `memory` |
| ----------------------- | ------- | ------: | ------------------: | ------------------: | ------------------: | ---------------------: |
| First link of a page    | Time    | 16.4 ms | 0.97 (0.93 to 1.11) | 0.78 (0.77 to 1.08) | 0.76 (0.72 to 0.83) |    0.69 (0.62 to 0.83) |
|                         | CPU     | 19.8 ms | 0.99 (0.90 to 1.02) | 0.79 (0.73 to 0.85) | 0.78 (0.73 to 0.82) |    0.60 (0.54 to 0.65) |
| Page with no change     | Time    | 11.0 ms | 0.99 (0.93 to 1.09) | 0.77 (0.75 to 0.88) | 0.76 (0.70 to 0.93) |    0.60 (0.51 to 0.64) |
|                         | CPU     | 13.8 ms | 1.00 (0.89 to 1.04) | 0.80 (0.78 to 0.82) | 0.79 (0.71 to 0.82) |    0.50 (0.46 to 0.52) |
|                         | Rows    |   4,578 |               4,578 |               5,025 |               5,016 |                  2,465 |
| Import of 500 games     | Time    | 61.3 ms | 0.98 (0.94 to 1.03) | 0.99 (0.89 to 1.08) | 1.00 (0.88 to 1.11) |    1.03 (0.93 to 1.15) |
|                         | CPU     | 55.3 ms | 0.98 (0.96 to 1.06) | 0.99 (0.94 to 1.09) | 0.99 (0.93 to 1.14) |    1.01 (0.95 to 1.08) |
|                         | Written |   1,200 |               1,200 |               1,200 |               1,200 |                  1,201 |
| First link after import | Time    | 26.2 ms | 0.90 (0.73 to 1.12) | 0.78 (0.63 to 0.94) | 0.71 (0.61 to 0.86) | 24.32 (18.98 to 30.92) |
|                         | CPU     | 27.1 ms | 0.95 (0.92 to 1.04) | 0.72 (0.65 to 0.87) | 0.68 (0.65 to 0.82) | 27.10 (23.13 to 31.89) |
|                         | Rows    |   9,889 |               9,889 |              11,366 |              11,366 |                532,271 |
| Database file           |         | 97.7 MB |             97.7 MB |             97.7 MB |            107.2 MB |                97.7 MB |
| Memory of the process   |         |  182 MB |              180 MB |              167 MB |              166 MB |                 360 MB |

By the rule, a rise of more than 5% also counts as a miss. `batch` reads 10% more rows, `batch-index` adds 9.7% to the file, and `memory` doubles the memory and moves its cost to the first link after each import. The process grew by 178 MB, and Cloudflare gives a Worker isolate 128 MB. I did not test `memory` against that limit.

## Rollback and regressions

- **This branch.** It adds scripts and evidence only. Reverting it leaves `src/` and `migrations/` as they are on `main`.
- **Index.** Building it on 114,000 games took 102 to 175 ms, and going back took 89 to 120 ms. It takes 5.6 MB more than the index it replaces. The file grows more, because the pages of the old index stay in it as free space.
- **Data.** After going back, all 172 schema objects and every row of all 80 tables were equal to those before the change, for both `batch-index` and `memory` on seeds 1 to 3. The file size does not go back without a `VACUUM`.
- **Order of a release.** The matcher on `main` names `games_search_name_all` in its SQL. With `batch-index` in place it fails with `no such index`, checked here. A real change would have to add the new index, release the code and only then drop the old one, and the other way round to go back.

## Noise

- `control` stayed within 6% of `base` warm. Its median was within 2% in all six columns.
- Single cold runs of the two copies differed by up to 18%. The plan calls a difference over 10% uncertain, but only when the bound or the runs have not settled a miss first. Here they have, and the gap to 10 times is far larger than 18%.
- The first link after an import has only 8 requests a seed, and the two copies differed by up to 27% there. The 24 times of `memory` is far outside that. The gain of `batch` in that row is not.
- The host changed speed between seeds, from 39.7 to 85.2 ms for the same work. The options take turns request by request, so the ratios stay steady.
- Each warm answer was compared with the first answer for its page in the same process. None changed. A cold process answers once, so its answer was not compared with another. The identity runs compared the answers of all options with those of `base`.

## Recommendation

Do not chase 10 times here. Matching a page of 400 titles takes about 19 ms next to the database, in a job that nobody waits for.

If queue time or CPU becomes a problem, start from `batch`. It needs no migration and keeps every answer, and it cuts the CPU of the link step by about 20%. It should first ask for names only where a listing has no store id, so that it does not read more rows. That needs a second trip for ids the catalog lacks, and I did not build it.

The wrong and missed links above matter more to players than the speed. The biggest groups are new games that reuse an old name, region tags, and editions written without a colon.

## Gaps

- **The delay in production is unknown.** 0, 5 and 40 ms are chosen from numbers in [`cost-performance.md`](../cost-performance.md). D1 in production was not measured.
- **Several pages in one trip.** The bound is for one page. A sweep that matches many pages in one statement, or runs them side by side, was not tried. It would change the linkers and how much a failure loses.
- **Other stores.** KV, R2 and Durable Objects were not tried. Each adds its own trip and a copy to keep current.
- **Partial reload.** `memory` loads everything again after an import. Loading only the changes would lower that cost but not the first load of a new process.
- **Labels.** The same agent wrote the hand labels and the prototypes. The order of the commits shows that the labels came first.
- **Synthetic catalog.** It has 114,000 games. The shares of each kind of listing are assumptions in [`catalog-match-world.mjs`](../../scripts/catalog-match-world.mjs), so the false and missed counts are not rates in production.
- **Merges during an import** were not timed for the new index, which has to be updated for them.

## Run it again

The plan and labels are commit `65b3d42`, made before any measurement. `timings.jsonl` comes from `6ab7d19`. Both sit on `7dc07bd8`. The other results come from the driver in the commit that adds this report. It added `free`, `rollback` and the reports, and the prototypes, the Worker and the world are still those of `6ab7d19`. The machine had 4 vCPUs (AMD EPYC), 8 GB, Node 24.22.1, SQLite 3.53.4 and workerd 1.20261201.1.

```sh
npm ci
node --test scripts/catalog-match.node.mjs

# Seeds 1 to 7. Timed parts one after another, about 3 minutes a seed.
node scripts/benchmark-catalog-match.mjs prepare --seed 1
node scripts/benchmark-catalog-match.mjs run --seed 1 --out timings.jsonl
node scripts/benchmark-catalog-match.mjs costs --seed 1 --out costs.jsonl
# Seeds 1 to 5.
node scripts/benchmark-catalog-match.mjs run --seed 1 --part warm --options base,control,free --out free.jsonl

# Not timed.
node scripts/benchmark-catalog-match.mjs labels --out label-results.jsonl
node scripts/benchmark-catalog-match.mjs identity --seed 1 --out identity.jsonl
node scripts/benchmark-catalog-match.mjs rollback --seed 1 --out rollback.jsonl

node scripts/benchmark-catalog-match.mjs report --in timings.jsonl
node scripts/benchmark-catalog-match.mjs report --in free.jsonl
node scripts/benchmark-catalog-match.mjs reportCosts --in costs.jsonl
```

The databases stay in `.wrangler/catalog-match/`, about 3 GB for seven seeds. Delete that folder afterwards.

## Raw results

- [`plan.md`](catalog-match/plan.md) holds the contract, workload and rule. [`labels.json`](catalog-match/labels.json) holds the 85 cases with the reason for each.
- [`timings.jsonl`](catalog-match/timings.jsonl) holds every paired run with every warm request, and [`free.jsonl`](catalog-match/free.jsonl) those of the `free` stub.
- [`costs.jsonl`](catalog-match/costs.jsonl), [`identity.jsonl`](catalog-match/identity.jsonl), [`label-results.jsonl`](catalog-match/label-results.jsonl) and [`rollback.jsonl`](catalog-match/rollback.jsonl) hold the rest.
- [`decisions.tsv`](catalog-match/decisions.tsv) holds the choices made on the way.
