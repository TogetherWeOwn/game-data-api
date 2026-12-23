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

## Changes to this plan

These changes came after the first measurement of `main`. The claim and the decision rule stayed the same.

- **Kernel instructions.** The first numbers counted user-mode work only. The write of the ranking turned out to spend most of its CPU time on pages in the kernel, so kernel instructions are now counted too. The verdict uses the user-mode number, which is the smaller gain.
- **Tighter stubs.** `floor` now writes with the cheapest statement I found. `packed` first copied 160 KB of text. It now keeps only game numbers, about 25 KB, and ranks them with the cheapest code I could write. Both changes lower the stubs and so raise the limit they show.
- **One more stub.** `score` runs only the arithmetic, grouping and sort of `blend()` on inputs that are already in memory.
- **Mixed revisions.** Equality is also checked for the old code on the new index and for the new code on the old index, because a deploy and a rollback pass through these states.
- **One more step after the first full measurement.** The ranks came from the order of rows inside a SQLite aggregate, which SQLite calls arbitrary. Commit `0cdd0718` sorts that list in the Worker. The comparison with `main` and the equality check were run again on that commit. The older counts of the single steps and the stubs are in `steps.jsonl`. The times were measured again too.
- **A shuffled input.** `any-order` hands that list to the Worker backwards. It has to store the same rows.
- **The index step was taken out.** Review showed that its migration would stop the Rollback workflow from going back past the release. `08e73b38` reverts it, and the counts, the equality check and the times were measured again on that commit. Without it the gain with kernel instructions is the smaller one, so the report leads with both numbers.
- **Three faults in the benchmark.** Without `--options` the equality check compared `main` with itself. A second run in the same file was compared with the first run's `main`. Runs side by side could read a half-unpacked source folder. All three now fail or cannot happen. No published file holds a run twice.
- **The outcome.** The rule for a smaller gain is not met. The candidate has equal rows and needs fewer instructions, but its median elapsed time was higher in seed 2 and the noise hides the reason. The code under `src/` is the same as on `main` again, and the candidate stays in the history as `08e73b38`.
