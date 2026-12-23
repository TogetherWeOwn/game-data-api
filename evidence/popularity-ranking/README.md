# Popularity ranking rebuilds: 100 times is a miss, and the candidate will not ship

Measured on December 22 and 23, 2026 with generated data. Nothing here ran in production.

**Status.** This folder is the evidence for a measured candidate that will not ship. The product code is the same as on `main`. The candidate is commit `08e73b38`, and [Repeat it](#repeat-it) shows how to fetch it.

**Result.** With the candidate a full rebuild needs 1.49 times fewer instructions in a warm Worker and 1.34 times fewer in a new one. Counting the kernel's work too, mostly page writes, it is 1.37 and 1.25 times. Every stored score, tie order and rank is the same as on `main`.

**100 times is out of reach.** Reading the 2,000 Steam peaks and writing 1,000 finished rows, with no ranking at all, is only 10.9 times cheaper than a whole rebuild on `main` in a warm Worker. The leanest redesign I could write is 59 times cheaper warm and 23 times cheaper in a new process, and the API could not read its result.

**The candidate would not make rankings fresher by itself.** The schedule decides that: Steam ranks are rebuilt every hour and IGDB lists once a day. No saving on the D1 bill is claimed either. D1 bills rows, and a full rebuild writes exactly as many as on `main` and reads four fewer of about 28,500. The proven saving is in instructions.

## Why the candidate will not ship

- **It misses the target.** The goal was 100 times.
- **A slowdown is not ruled out.** In seed 2 the median elapsed time rose from 123.67 to 173.43 ms warm and from 232.71 to 659.29 ms in a new process. The server's noise is large, so this does not prove a slowdown either. The [plan](plan.md) lets product code change only when elapsed time does not rise, and that is not shown.
- **One result has no size limit.** The candidate reads all Steam aliases of the ranked games as one JSON value. The query sets no limit on its size, and D1 allows 2 MB for one value. The full-size snapshots hold at most two aliases for each of 1,000 games, which is less than 0.2 MB. No test covers a value near the limit.

## Compute of one rebuild

Millions of instructions of the `workerd` process, which runs the Worker and D1. Each cell is the median of 15 runs (three seeds, five rounds), with the lowest and highest in brackets.

| Part                          |           `main`, user |        Candidate, user |             Times fewer | Times fewer, with kernel |
| ----------------------------- | ---------------------: | ---------------------: | ----------------------: | -----------------------: |
| Full rebuild, warm            | 299.6 (296.1 to 307.8) | 199.9 (198.8 to 217.4) | **1.49** (1.41 to 1.54) |      1.37 (1.34 to 1.42) |
| Full rebuild, new process     | 379.5 (374.0 to 383.3) | 283.3 (272.6 to 294.6) | **1.34** (1.29 to 1.39) |      1.25 (1.20 to 1.30) |
| Hourly ranking, warm          | 228.7 (227.2 to 239.2) | 160.4 (159.4 to 174.3) |     1.43 (1.31 to 1.49) |      1.31 (1.23 to 1.36) |
| Hourly ranking, new process   | 308.9 (304.8 to 321.1) | 239.9 (231.1 to 246.0) |     1.29 (1.25 to 1.37) |      1.21 (1.17 to 1.28) |
| Daily IGDB lists, warm        |    70.0 (69.8 to 70.4) |    41.3 (40.8 to 41.7) |     1.70 (1.68 to 1.71) |      1.65 (1.62 to 1.68) |
| Daily IGDB lists, new process |    73.6 (73.5 to 78.7) |    45.6 (45.0 to 50.6) |     1.62 (1.46 to 1.71) |      1.56 (1.39 to 1.69) |

A second copy of `main` came out between 0.97 and 1.04 times `main` for the full rebuild in user mode, and between 0.98 and 1.04 with the kernel. That is the noise. The smallest gain in any single run, 1.20 times, is well above it.

**Time does not prove a gain, and it does not rule out a slowdown.** The table compares each full rebuild with the `main` run of the same seed and round, nine pairs in all. The candidate is ahead in more than half of the pairs, but a second copy of `main` is often far from `main` too. The claim rests on the instruction counts alone.

| Full rebuild              | `main`, ms | Candidate, ms |        Times faster | Second copy of `main` | Faster in |
| ------------------------- | ---------: | ------------: | ------------------: | --------------------: | --------: |
| CPU time, warm            |       80.0 |          69.7 | 1.15 (0.85 to 2.03) |   1.04 (0.84 to 1.55) |    8 of 9 |
| CPU time, new process     |      120.2 |         108.6 | 1.03 (0.85 to 1.17) |   0.98 (0.67 to 1.35) |    7 of 9 |
| Elapsed time, warm        |      123.7 |         109.6 | 1.15 (0.59 to 6.45) |   1.08 (0.44 to 4.11) |    6 of 9 |
| Elapsed time, new process |      202.6 |         177.3 | 1.03 (0.32 to 8.80) |   1.10 (0.55 to 4.73) |    5 of 9 |

The server has 32 cores and had a load between 36 and 68 during this run. The run hit its time limit once. Its complete rounds were kept, and the last two rounds of the third seed ran a few seconds later. Each version ran first, second and third equally often.

These are the medians of the three rounds of each seed. In seed 2 the candidate was slower than both copies of `main`, warm and in a new process. In seed 3 it was slightly slower in a new process.

| Elapsed time, ms    | `main` | Second copy of `main` | Candidate |
| ------------------- | -----: | --------------------: | --------: |
| Seed 1, warm        |  146.5 |                  67.4 |      56.6 |
| Seed 1, new process |   90.3 |                 163.3 |      87.5 |
| Seed 2, warm        |  123.7 |                 149.2 |     173.4 |
| Seed 2, new process |  232.7 |                 250.4 |     659.3 |
| Seed 3, warm        |  118.5 |                 109.6 |     109.6 |
| Seed 3, new process |  184.2 |                 184.0 |     188.7 |

| Full rebuild    | `main` | Candidate |
| --------------- | -----: | --------: |
| D1 round trips  |     10 |         9 |
| D1 rows read    | 28,488 |    28,484 |
| D1 rows written |  5,209 |     5,209 |

The table shows seed 1. The other seeds have other totals and the same differences. Seed 2 goes from 28,565 to 28,561 rows read and writes 5,244. Seed 3 goes from 28,540 to 28,536 and writes 5,221. All 30 pairs in `counts.jsonl` agree, which is five warm and five new-process rounds for each seed. Four rows are 0.014 percent, too few to call a saving. The round trip saved did not show up as a shorter elapsed time above the noise.

## What the candidate changes

Each step is one commit, measured on top of the one before it. The numbers are the full rebuild against `main`.

| Step                                                                                                                  | Warm, user | New process, user | Warm, with kernel |
| --------------------------------------------------------------------------------------------------------------------- | ---------: | ----------------: | ----------------: |
| `8e4138a7`: `storePopularity` sends arrays, so SQLite does not parse an object again for each field                   |       1.10 |              1.08 |              1.07 |
| `756f653d`: D1 returns each input as one JSON value, not about 7,250 rows. One round trip fewer                       |       1.40 |              1.30 |              1.30 |
| `c6ea4e7c`: a `LIMIT` makes SQLite build the JSON text of a row once, not once for each of nine columns               |       1.50 |              1.35 |              1.37 |
| `0cdd0718`: the Worker sorts the Steam list itself, because SQLite does not promise the order of rows in an aggregate |       1.49 |              1.34 |              1.37 |

The last row is the candidate, `08e73b38`, from the run in the first table. The others are an earlier run, kept in `steps.jsonl` with the stubs below.

**One step was measured and taken out.** It was `bbb1f354`, and `0cdd0718` in `counts.jsonl` still has it. With `global_blend_subject` on `(at, subject)` one ranking writes neighbouring pages, and the full rebuild gets 1.52 times cheaper warm, or 1.72 times with the kernel. Its migration drops an index and builds a unique one. `scripts/rollback-safety.mjs` calls that destructive, so the Rollback workflow would refuse to go back past the release. Nearly all of the gain is page writes in local D1, which production may not share.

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

The snapshots also hold equal peaks, zero peaks, old samples, games with several apps, IGDB ids without a game, and short, empty, missing and expired lists. Five planted mistakes, such as a reversed tie order, were all found. Handing the Steam list to the Worker backwards changed nothing (`planted.jsonl`).

## Costs and limits

- **The candidate has no migration.** Tables and indexes stay as they are, so the old and the new Worker could run on the same database.
- **Local D1 is not production D1.** The code of SQLite is the same, but storage, network and D1's own layer differ. The instruction counts hold for this machine and `workerd` 1.20261201.1.
- **The snapshot is a guess at production.** No production numbers were read. Sizes come from the code's limits and the user guide.
- **What I tried and dropped** is in `decisions.tsv`. It includes a rewrite of `blend()` and the whole ranking as one SQL statement, which was slower.
- **The next thing to look at is the bill, not the CPU.** An hourly ranking writes 3,115 rows, because each place is one row in a table with three indexes. Fewer rows would allow more rebuilds for the same money, but the API's reads would have to change with them.

## Repeat it

You need Linux, `npm ci`, and `sudo` rights for `perf`.

```sh
# The measured commits are in the history of pull request 397, not on main
git fetch origin pull/397/head
cd evidence/popularity-ranking
# Before and after, in instructions
node benchmark.mjs run --next 08e73b38 --options base,control,0cdd0718,next --seeds 1,2,3 --stubs "" --rounds 0,1,2,3,4 --out new-counts.jsonl
node benchmark.mjs report --in new-counts.jsonl
# The single steps and the stubs
node benchmark.mjs run --next bbb1f354 --options base,8e4138a7,756f653d,c6ea4e7c,next --parts full --seeds 1,2,3 --rounds 0,1,2,3,4 --out new-steps.jsonl
# Before and after, in time. Run it alone.
node benchmark.mjs run --next 08e73b38 --options base,control,next --parts full --stubs "" --jobs 1 --seeds 1,2,3 --rounds 0,1,2 --out new-timings.jsonl
node benchmark.mjs report --in new-timings.jsonl --keys cpuMs,ms
# Same stored rows
node benchmark.mjs parity --next 08e73b38 --options base,next --edges 2000 --seeds 1,2,3,4,5,6,7,8
# The planted mistakes. This one has to fail.
node benchmark.mjs parity --next 08e73b38 --options base,next,any-order,wrong-tie,wrong-rank,wrong-floor,wrong-window,wrong-order --edges 60 --seeds 1
```

Always name the candidate with `--next`. Without it, `next` is the working tree, which is the same as `main` here, and the comparison proves nothing. `base` is `main` at `545b4ffe`. A result file has to be new. The fetch also works after a squash merge or when the branch is gone. The [plan](plan.md) has the definitions and the rule, and lists what changed in it.
