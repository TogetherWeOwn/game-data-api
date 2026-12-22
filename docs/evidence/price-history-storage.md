# Packed price history, measured for #384

Measured on December 22, 2026 with synthetic data. Nothing here runs in production.

**Result: a miss.** Packing cuts stored bytes by more than 90% at one year of history, and every observation comes back exactly. It gets there by moving work into the daily archive job. The rule written before the first measurement counts that as a miss.

- **Bytes.** Price history takes 4.7% to 5.0% of today's bytes over D1 and R2 together, and 8.7% to 9.3% of today's D1 bytes. That is five seeds at 365 days.
- **Exactness.** All 1,077,194 observations of those five seeds came back in order with the same values and types.
- **Cost.** A history page takes about 25% more CPU. The daily job takes about 6 times as much CPU, writes 1,587 D1 rows instead of 22 and reads 683 R2 objects instead of 5. Price windows, lows and price writes get cheaper.
- **Age matters.** At 90 days of history the packed layout still takes 16.8% of today's D1 bytes. The 90% cut needs about a year of rows.

## What was compared

| Layout             | How it stores a price change                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Base               | The tables, indexes, triggers and R2 objects of `main` at `7dc07bd8`                                               |
| Compressed archive | Base, with each R2 object deflated on its own                                                                      |
| Rows               | One SQL row per change, with repeated text moved to small tables                                                   |
| Packed             | New rows stay in `game_price_snapshot`. The daily job moves them into one blob per offer and one R2 object per day |

Packed drops the triggers that fill the two lows tables, leaves those tables empty and works the lows out when they are read. The code is in [`price-history-store.mjs`](../../scripts/price-history-store.mjs) and [`price-history-codec.mjs`](../../scripts/price-history-codec.mjs). No file under `src/` or `migrations/` changed.

The bytes are whole D1 pages after the arrivals were played in order, free pages included, plus the key and body of every R2 object under `history/`. Indexes, small lookup tables, page checksums, monthly product lists and completion markers all count. `price_current`, `price_check` and the raw store bodies are the same in every layout and do not count.

## Bytes

Five seeds, 365 days, all five stores in one database. Each cell is the range over the seeds.

| Layout             |             D1 |             R2 |      D1 and R2 | Seed 1 bytes |
| ------------------ | -------------: | -------------: | -------------: | -----------: |
| Base               |           100% |           100% |           100% |  281,393,555 |
| Compressed archive |           100% | 28.1% to 28.5% | 45.4% to 45.5% |  127,886,285 |
| Rows               | 18.7% to 18.9% |   3.5% to 3.6% |   7.2% to 7.3% |   20,124,941 |
| Packed             |   8.7% to 9.3% |   3.5% to 3.6% |   4.7% to 5.0% |   13,346,061 |

Rows and Packed use the same daily R2 object. In D1, base uses about 313 bytes for each observation and Packed uses 27 to 29.

The result depends on the store. These are the D1 shares with each store in its own database.

| Store            |      Packed D1 | Packed D1 and R2 | Changes that share one source hash |
| ---------------- | -------------: | ---------------: | ---------------------------------: |
| Steam            | 10.3% to 10.6% |     5.3% to 5.4% |                         4.1 to 4.4 |
| GOG              | 10.6% to 10.9% |     5.2% to 5.3% |                         5.1 to 5.3 |
| eShop            |   8.6% to 9.3% |     3.6% to 3.7% |                       16.9 to 17.8 |
| PSN              |   6.7% to 8.2% |     3.0% to 3.1% |                       22.7 to 23.4 |
| Green Man Gaming | 16.3% to 17.0% |   12.4% to 12.6% |                                1.7 |

A source hash is 32 random bytes and does not compress, so stores that read one product per page gain least. GMG misses on both counts. Steam and GOG miss on D1 alone and pass in the shared database, where small tables are not repeated for each store.

Other histories, seed 1, as the sum of the five stores:

| History                        | Packed D1 | Packed D1 and R2 |
| ------------------------------ | --------: | ---------------: |
| 90 days                        |     16.8% |             7.1% |
| 365 days                       |      9.7% |             5.0% |
| 730 days                       |      8.8% |             4.7% |
| 365 days, every body different |      9.9% |             5.0% |

The hashes alone set a floor of 1.7% of base D1 bytes, and 6.5% to 6.7% for GMG. That floor does not rule out 90%. If every GMG body were different, the floor would be 11.5% of its D1 bytes, and no layout that keeps the hashes could cut that store by 90%.

After a `VACUUM` of both sides, Packed takes 8.2% to 8.3% of D1.

## Exactness

- **Rows.** Every observation was compared with the base table by position, value and type. The five seeds held late arrivals (3,767), duplicates (6,008), repeated prices (3,237), corrections (531), missing prices (3,620), free prices (4,197), sale ends (459,510), member prices, editions that share a release's sales, seven currencies and gaps.
- **Answers.** The history page and the price windows gave the same JSON as `src/` for every offer of seeds 1 and 2. So did 48 price writes, the resulting `price_current` rows and one day of archive objects. The lows gave the same JSON for every offer whose product had no correction.
- **Lows after a correction.** Insert triggers fill the lows tables of today, so correcting a row leaves its old price in them. That happens on `main` now. Packed works the lows out again. The offers of corrected products (432 on seed 1 and 575 on seed 2) were left out of the lows comparison with `src/`. In the five seeds, 206 corrected offers ended with lows that differ from the tables of today.
- **Rollback.** Unpacking gave back every row of `game_price_snapshot` with the same values and types in each run, in about 6 seconds for 216,000 rows. It can stop halfway and start again. The two lows tables matched for offers without a correction. Corrected offers were left out of that comparison, so this does not show that a rollback restores the lows tables exactly.
- **Bad input.** Cut, changed, swapped and longer blobs are refused. So are rows the table of today refuses.

The tests in [`price-history.node.mjs`](../../scripts/price-history.node.mjs) cover the same cases and run in CI. They also check that a pack fails whole when another writer changes its rows, and that the daily job can stop and run again.

## Cost

Each layout ran in its own `workerd` with local D1 and R2. The base side calls the functions of `src/` unchanged. The layouts took turns request by request, so a change in the speed of the host reached all of them. A second copy of the base shows the noise. CPU is the whole process, so it holds the Worker, SQLite and R2.

Seed 1 had six runs and seed 2 had three. Each cell with two times is base to packed, as the median of the runs. A ratio is the median of the ratios in each run, with the lowest and highest in brackets.

### CPU, warm

| Work                                    |          Seed 1 |       Ratio, seed 1 | Two base copies, seed 1 |       Ratio, seed 2 |
| --------------------------------------- | --------------: | ------------------: | ----------------------: | ------------------: |
| History page                            | 1.59 to 1.95 ms | 1.27 (1.15 to 1.32) |            0.98 to 1.05 | 1.25 (1.18 to 1.37) |
| Price windows, 100 products             |  10.3 to 8.3 ms | 0.82 (0.79 to 0.83) |            0.95 to 1.03 | 0.78 (0.74 to 0.79) |
| Price windows, one product, all regions | 3.94 to 3.90 ms | 0.98 (0.97 to 1.00) |            0.96 to 1.03 | 1.00 (0.99 to 1.01) |
| Historical lows                         | 1.73 to 1.61 ms | 0.95 (0.91 to 0.99) |            0.96 to 1.02 | 0.95 (0.91 to 0.97) |
| Price write, about 5 changes            | 13.4 to 12.0 ms | 0.92 (0.88 to 0.95) |            0.95 to 1.02 | 0.93 (0.91 to 0.94) |
| Daily job, five stores                  |    93 to 536 ms | 5.76 (4.73 to 6.81) |            0.85 to 1.04 | 6.04 (5.68 to 9.21) |

### Time, warm and cold

Warm is the median request. Cold is the first request of its kind in a new process, with none of the database in the page cache.

| Work                        |    Warm, seed 1 |          Warm ratio |  Cold, seed 1 |  Cold ratio, seed 1 | Two base copies, cold |  Cold ratio, seed 2 |
| --------------------------- | --------------: | ------------------: | ------------: | ------------------: | --------------------: | ------------------: |
| History page                | 1.66 to 2.00 ms | 1.22 (1.10 to 1.27) | 4.8 to 6.6 ms | 1.39 (0.66 to 2.49) |          0.76 to 1.42 | 1.53 (1.52 to 1.95) |
| Price windows, 100 products |  10.4 to 8.0 ms | 0.78 (0.76 to 0.84) |   57 to 29 ms | 0.48 (0.14 to 0.71) |          0.59 to 1.18 | 0.33 (0.29 to 0.40) |
| Price windows, one product  | 4.01 to 3.94 ms | 0.98 (0.96 to 0.99) | 9.5 to 9.3 ms | 1.07 (0.67 to 1.80) |          0.83 to 2.71 | 1.02 (0.55 to 1.42) |
| Historical lows             | 1.80 to 1.66 ms | 0.93 (0.84 to 0.95) | 8.3 to 6.9 ms | 0.73 (0.38 to 1.13) |          0.38 to 1.20 | 0.76 (0.69 to 0.84) |
| Price write                 | 16.1 to 14.5 ms | 0.91 (0.90 to 0.98) |   52 to 31 ms | 0.61 (0.40 to 0.73) |          0.92 to 1.47 | 0.47 (0.42 to 0.53) |
| Daily job                   |   137 to 606 ms | 4.48 (3.30 to 5.51) | 351 to 104 ms | 0.24 (0.14 to 4.85) |          0.96 to 1.23 | 0.15 (0.15 to 0.28) |

The cold daily job is one store, and the store changes with each run. Base reads every stored change to find one day, so a cold start costs it most. The cold history page and the cold lows of seed 1 are inside the noise and settle nothing.

### Reads, writes and trips

Seed 1, for each request. The daily job is all five stores together.

| Work                        |      D1 rows read | D1 rows written | D1 trips | R2                                                                          |
| --------------------------- | ----------------: | --------------: | -------: | --------------------------------------------------------------------------- |
| History page                |      20.3 to 26.8 |               0 |   1 to 1 | none                                                                        |
| Price windows, 100 products |    3,217 to 1,064 |               0 |   1 to 1 | none                                                                        |
| Price windows, one product  |        280 to 188 |               0 |   1 to 1 | none                                                                        |
| Historical lows             |      52.9 to 40.7 |               0 |   1 to 1 | none                                                                        |
| Price write                 |        432 to 380 |    54.6 to 41.0 |   1 to 1 | 2 heads and 2 writes in both                                                |
| Daily job                   | 216,629 to 14,576 |     22 to 1,587 | 10 to 20 | 5 to 683 reads, 15 to 20 writes, and 5 each of new lists, heads and deletes |

Over every offer of seed 1, a history page pulled 22.3 KB out of D1 instead of 9.9 KB.

## Why it misses

- **History pages.** Shared hashes are stored 50 to a page to keep indexes small. A page of history needs a few of them and loads all 50 each time.
- **Daily job.** Each successful store read leaves a small confirmation object in R2. They hold 36% of today's bytes. Deflated one by one they still take 18.6% to 18.9% of today's total. Rows and Packed merge them instead, at one R2 read each. The rows of the day are also written a second time, in packed form.
- **D1 writes come out even.** A price write saves about 2.7 rows for each change and the daily job adds about 2.3 (calculated from the counts above). The work moves instead of going away.

Deflating each confirmation alone cannot reach 90%, so both layouts that got there moved work into the daily job. That does not prove every layout must. Two cheaper ideas are listed under the gaps.

## Recommendation

Do not adopt the packed layout now. If stored bytes become a problem, start with the daily R2 object alone. It would leave D1 as it is and bring all bytes to about 27% of today (calculated from the results, not measured as a layout). It still costs the extra R2 reads in the daily job.

## Gaps

- **Not built.** The previous-price readers in `src/exports/data.ts`, the view and triggers of migration 0041, the sale-event replay of migration 0032, `hasPublicHistory`, and the unsellable flags when windows are off. They read `game_price_snapshot` directly and would need the packed form.
- **Not measured.** The one-off move of the rows already stored, CPU and billing in production, and requests that overlap the daily job.
- **Not tried.** Appending packed text inside SQL at write time, and keeping product lists out of confirmations when they are first written, through a shared dictionary or a reference. Either might avoid part of the daily work.
- **Synthetic world.** The rates of price changes, late readings and corrections are assumptions, listed in [`price-history-world.mjs`](../../scripts/price-history-world.mjs). GMG shows how far the result depends on them.
- **Thin D1 margin.** Packed D1 is 8.7% to 9.3% against a limit of 10%. A shorter history or fewer changes on each source page goes over it.

## Run it again

The bytes, exactness and parity results come from commit `739206b0`. The timings come from `02604ac5`, which changed only the timing script. Both sit on `7dc07bd8`. The machine had 4 vCPUs (AMD EPYC), Node 24.22.1 and SQLite 3.53.4.

```sh
npm ci
node --test scripts/price-history.node.mjs

# Bytes, exact rows and rollback. Seeds 1 to 5, one or two minutes each.
node scripts/benchmark-price-history.mjs --seeds 1 --days 365 --out bytes.jsonl
node scripts/benchmark-price-history.mjs --seeds 1 --days 365 --stores gmg --out bytes.jsonl
node scripts/benchmark-price-history.mjs --seeds 1 --days 365 --stores gmg --volatile --out bytes.jsonl

# Same answers and costs. Seeds 1 and 2.
node scripts/benchmark-price-history-cost.mjs prepare --seed 1 --layout base
node scripts/benchmark-price-history-cost.mjs prepare --seed 1 --layout packed
for part in history windows lows changes; do
  node scripts/benchmark-price-history-cost.mjs parity --seed 1 --part $part --out parity.jsonl
done
node scripts/benchmark-price-history-cost.mjs run --seed 1 --runs 6 --out timings.jsonl
node scripts/benchmark-price-history-cost.mjs report --in timings.jsonl
```

The cost script keeps its databases in `.price-history/`. Delete that folder afterwards.

## Raw results

- [`plan.md`](price-history-storage/plan.md) holds the rule, written before the first measurement.
- [`bytes.jsonl`](price-history-storage/bytes.jsonl) holds sizes, exact comparisons, rollbacks and worlds.
- [`parity.jsonl`](price-history-storage/parity.jsonl) holds the comparison with `src/`, with counts.
- [`timings-seed-1.jsonl`](price-history-storage/timings-seed-1.jsonl) and [`timings-seed-2.jsonl`](price-history-storage/timings-seed-2.jsonl) hold every run of the tables above.
- [`timings-sequential.jsonl`](price-history-storage/timings-sequential.jsonl) holds a first set that is not used. It timed one layout after the other, and two copies of the base differed by up to 2.4 times in CPU because the host changed speed. It also found more CPU in the daily job.
- [`decisions.tsv`](price-history-storage/decisions.tsv) holds the choices made on the way.
