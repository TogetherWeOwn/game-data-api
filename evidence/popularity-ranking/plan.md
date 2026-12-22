# Plan: rebuild popularity rankings with 100 times less compute

Written on December 22, 2026, before the first measurement.

## The claim to test

"A rebuild of the popularity rankings uses at least 100 times less compute than `main` at `545b4ffe`, and stores the same score, tie order and rank for every game."

## What a rebuild is

A rebuild starts from one snapshot of the inputs and ends when the rankings are in D1.

| Part    | Code                                  | How often    | Input                                      | Stored result                       |
| ------- | ------------------------------------- | ------------ | ------------------------------------------ | ----------------------------------- |
| `store` | `storePopularity`, once for each type | Once a day   | Four IGDB lists of up to 500 games         | `global_igdb_popularity`, freshness |
| `blend` | `snapshotBlend`                       | Once an hour | Steam peaks, the IGDB ranks, two old hours | `global_blend`, `global_blend_meta` |

`full` is `store` and then `blend`. The claim is about `full`. `blend` alone is reported too, because it is 23 of the 24 rebuilds in a day.

Fetching from Steam and IGDB is outside the rebuild. So are the sampling tiers and the daily Steam rank snapshot, which have their own statements in `hourly.ts`.

## How compute is counted

- The Worker and D1 run in one local `workerd` process. The main number is the user-mode instructions of that process during the rebuild, from the hardware counters. A busy server does not change it much.
- CPU time, elapsed time, D1 trips, rows read and rows written are reported next to it.
- `warm` is a Worker that has done the rebuild many times. `cold` is the first rebuild in a new process whose database pages are already in memory. The hourly job is closer to `cold`.
- A second copy of `main` runs as `control`. Its distance from `base` is the noise.

## Same snapshot, same answer

The snapshot is generated from a seed. It holds equal peaks, equal IGDB values, equal scores, apps without a catalog game, IGDB ids without a catalog game, games with several apps, old samples, zero peaks, short, empty and expired lists, and missing or incomplete earlier hours.

Every column of every row in the stored tables must match `base` for each snapshot. One different value fails the option.

## Limits

Stubs show the least work that any design has to do. They are not rebuilds.

- `floor` reads the 2,000 peaks and writes 1,000 finished rows into today's tables.
- `packed` reads all inputs as one stored value and writes the whole ranking as one row. It stands for any redesign of the tables.
- `trip` asks D1 for one constant.

## Decision

- **Passed:** `full` is at least 100 times cheaper in every seed, warm and cold, with no difference in the stored rows.
- **Impossible:** a stub that every design has to pay for is less than 100 times cheaper than `base`.
- **Missed:** the best option with equal rows stays under 100.
- **Smaller proven gain:** an option with equal rows is cheaper than `base` by more than three times the distance of `control` in every seed, warm and cold, and costs no more in elapsed time, trips, rows read or rows written. Only then does code under `src/` change.
