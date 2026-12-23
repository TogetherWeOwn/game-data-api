# Popularity ranking rebuilds: 100 times is a miss, 1.4 to 1.5 times is proven

Measured on December 22 and 23, 2026 with generated data. Nothing here ran in production.

**Result.** A full rebuild now needs 1.53 times fewer instructions in a warm Worker and 1.40 times fewer in a new one. Counting the kernel's page writes too, it is 1.75 and 1.65 times. Every stored score, tie order and rank is the same as on `main`.

**100 times is out of reach.** Reading the 2,000 Steam peaks and writing 1,000 finished rows, with no ranking at all, is only 10.9 times cheaper than a whole rebuild on `main` in a warm Worker. The leanest redesign I could write is 59 times cheaper warm and 23 times cheaper in a new process, and the API could not read its result.

**This does not make rankings fresher by itself.** The schedule decides that: Steam ranks are rebuilt every hour and IGDB lists once a day. D1 bills rows read and written, and both stay the same, so the saving is CPU time.

## Compute of one rebuild

Millions of instructions of the `workerd` process, which runs the Worker and D1. Each cell is the median of 15 runs (three seeds, five rounds), with the lowest and highest in brackets.

| Part                          |           `main`, user |      This change, user |             Times fewer | Times fewer, with kernel |
| ----------------------------- | ---------------------: | ---------------------: | ----------------------: | -----------------------: |
| Full rebuild, warm            | 297.6 (294.7 to 304.6) | 193.8 (193.4 to 201.5) | **1.53** (1.49 to 1.57) |      1.75 (1.62 to 1.79) |
| Full rebuild, new process     | 379.4 (374.2 to 389.5) | 271.4 (266.7 to 274.8) | **1.40** (1.38 to 1.45) |      1.65 (1.62 to 1.73) |
| Hourly ranking, warm          | 228.2 (227.2 to 239.2) | 154.3 (153.6 to 173.5) |     1.48 (1.32 to 1.56) |      1.76 (1.59 to 1.84) |
| Hourly ranking, new process   | 312.3 (303.9 to 318.5) | 229.8 (221.4 to 234.7) |     1.36 (1.32 to 1.42) |      1.66 (1.63 to 1.75) |
| Daily IGDB lists, warm        |    69.9 (69.7 to 70.4) |    41.3 (40.9 to 42.0) |     1.69 (1.67 to 1.71) |      1.65 (1.64 to 1.69) |
| Daily IGDB lists, new process |    73.7 (73.5 to 78.7) |    45.5 (45.1 to 50.7) |     1.63 (1.45 to 1.74) |      1.58 (1.40 to 1.69) |

A second copy of `main` came out between 0.97 and 1.03 times `main` for the full rebuild in user mode, and between 0.97 and 1.05 with the kernel. That is the noise.

**Time points the same way, but the noise is nearly as big as the gain.** The table compares each full rebuild with the `main` run of the same seed and round, nine pairs in all. Read it as a direction, not a size.

| Full rebuild              | `main`, ms | This change, ms |        Times faster | Second copy of `main` | Faster in |
| ------------------------- | ---------: | --------------: | ------------------: | --------------------: | --------: |
| CPU time, warm            |       66.9 |            39.5 | 1.60 (1.23 to 2.58) |   1.09 (0.90 to 1.47) |    9 of 9 |
| CPU time, new process     |      100.0 |            62.2 | 1.37 (1.01 to 2.63) |   1.04 (0.83 to 1.24) |    9 of 9 |
| Elapsed time, warm        |       85.0 |            48.9 | 1.75 (1.49 to 3.23) |   1.10 (0.84 to 1.43) |    9 of 9 |
| Elapsed time, new process |      131.2 |            61.0 | 1.72 (0.73 to 3.77) |   1.04 (0.83 to 1.39) |    8 of 9 |

The server has 32 cores and had a load between 33 and 48 during this run, with this repository's own push checks running for part of it. Each version ran first, second and third equally often.

| Full rebuild    | `main` | This change |
| --------------- | -----: | ----------: |
| D1 round trips  |     10 |           9 |
| D1 rows read    | 28,488 |      28,484 |
| D1 rows written |  5,209 |       5,209 |

## What changed

Each step is one commit, measured on top of the one before it. The numbers are the full rebuild against `main`.

| Step                                                                                                    | Warm, user | New process, user | Warm, with kernel |
| ------------------------------------------------------------------------------------------------------- | ---------: | ----------------: | ----------------: |
| `8e4138a7`: `storePopularity` sends arrays, so SQLite does not parse an object again for each field     |       1.10 |              1.08 |              1.07 |
| `756f653d`: D1 returns each input as one JSON value, not about 7,250 rows. One round trip fewer         |       1.40 |              1.30 |              1.30 |
| `c6ea4e7c`: a `LIMIT` makes SQLite build the JSON text of a row once, not once for each of nine columns |       1.50 |              1.35 |              1.37 |
| `bbb1f354`: `global_blend_subject` starts with the hour, so one ranking writes neighbouring pages       |       1.53 |              1.40 |              1.75 |

## Why 100 times is out of reach

100 times fewer instructions means at most 3.0 million warm and 3.8 million in a new process.

| What runs                                                                        | Warm, millions | Times below `main` | New process, millions | Times below `main` |
| -------------------------------------------------------------------------------- | -------------: | -----------------: | --------------------: | -----------------: |
| `floor`: read the 2,000 peaks, write 1,000 finished rows                         |           27.4 |               10.9 |                  29.0 |               13.1 |
| `score`: only the arithmetic, grouping and sort of `blend()`, no D1              |           27.8 |               10.8 |                  61.7 |                6.1 |
| `packed`: all inputs in one row as numbers, a minimal ranking, result in one row |            5.1 |               58.8 |                  16.5 |               23.2 |
| `trip`: ask D1 for one constant                                                  |            1.2 |                249 |                   2.1 |                176 |

- **With today's tables it is impossible.** Every design that keeps them pays for `floor`.
- **With other tables I found no way.** `packed` skips the catalog lookups, the 24-hour and 7-day changes and the updates of its own input, and still misses. Only `trip` is under the budget, and it leaves less than 2 million instructions for everything else.

## Same score, tie order and rank

Every column of every row in `global_igdb_popularity`, `global_igdb_popularity_freshness`, `global_blend`, `global_blend_meta` and `job_lease` matched `main`:

- 2,000 small snapshots made of edge cases, with 57,162 stored places, 738 equal scores, 54,580 equal IGDB values, 10,088 places without a catalog game, 94 empty rankings and 797 without a ranking from a day earlier.
- 8 snapshots of the real size: 20,000 tracked apps, 60,000 games, four lists of 500 and eight days of hourly rankings.
- The old code on the new index and the new code on the old index, because a deploy and a rollback pass through both.

The snapshots also hold equal peaks, zero peaks, old samples, games with several apps, IGDB ids without a game, and short, empty, missing and expired lists. Five planted mistakes, such as a reversed tie order, were all found (`planted.jsonl`).

## Costs and limits

- **The new index is built once.** On eight days of rankings, 192,000 rows, the migration wrote 192,001 rows and took 0.24 seconds in local D1. The row check in `scripts/ci-deploy.sh` runs on an empty database, so it does not show this.
- **Local D1 is not production D1.** The code of SQLite is the same, but storage, network and D1's own layer differ. The instruction counts hold for this machine and `workerd` 1.20261201.1.
- **The snapshot is a guess at production.** No production numbers were read. Sizes come from the code's limits and the user guide.
- **What I tried and dropped** is in `decisions.tsv`. It includes a rewrite of `blend()` and the whole ranking as one SQL statement, which was slower.
- **The next thing to look at is the bill, not the CPU.** An hourly ranking writes 3,115 rows, because each place is one row in a table with three indexes. Fewer rows would allow more rebuilds for the same money, but the API's reads would have to change with them.

## Repeat it

You need Linux, `npm ci`, and `sudo` rights for `perf`.

```sh
cd evidence/popularity-ranking
# Before and after, in instructions
node benchmark.mjs run --next bbb1f354 --options base,control,next --seeds 1,2,3 --rounds 0,1,2,3,4 --out counts.jsonl
node benchmark.mjs report --in counts.jsonl
# Before and after, in time. Run it alone.
node benchmark.mjs run --next bbb1f354 --options base,control,next --parts full --stubs "" --jobs 1 --seeds 1,2,3 --rounds 0,1,2 --out timings.jsonl
node benchmark.mjs report --in timings.jsonl --keys cpuMs,ms
# Same stored rows
node benchmark.mjs parity --next bbb1f354 --options base,next,545b4ffe+bbb1f354,bbb1f354+545b4ffe --edges 2000 --seeds 1,2,3,4,5,6,7,8
# The planted mistakes. This one has to fail.
node benchmark.mjs parity --next bbb1f354 --options base,next,wrong-tie,wrong-rank,wrong-floor,wrong-window,wrong-order --edges 60 --seeds 1
```

`--next tree` measures the working tree. `base` is `main` at `545b4ffe`. The [plan](plan.md) has the definitions and the rule, and lists what changed in it.
