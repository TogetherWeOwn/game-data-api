# #389 plan, written before any measurement

Base `7dc07bd8f237478bd493aa8f31e3583c868d85e3`. One Boat machine of the default size. Synthetic data only, no network.
This file is committed before the replay exists and before any prototype.

## What an upstream refresh is

A player request never reads a store. The hourly cron plans the reads, the queue delivers them, and `handleQueue` makes them.
"Concurrent requests" are therefore queue messages for the same read that overlap or repeat.

The replay drives the real `runScheduler` and `handleQueue` with five stores, which together use every path that reads a store without claiming it first:

| Store | Path                                                              |
| ----- | ----------------------------------------------------------------- |
| Steam | batch by product, daily and faster buckets that share products    |
| Xbox  | batch in several calls per message, and sale pages read with POST |
| GOG   | listing with many paced pages                                     |
| PSN   | full and sale sweeps of the same grid, and product pages          |
| EA    | full and sale sweeps of the same grid, and product pages          |

Canaries, the GOG pilot, the Steam seed, slugs and Global sampling already claim their slot, so they only appear as ordinary calls.
The Xbox seed and the subscription refresh have no claim either. They run about once a day and are counted as a gap, not measured.

## Freshness contract

Taken from `docs/user/README.md`, `docs/stores.md` and the adapters. It does not change.

1. Each message is an **obligation**: its products or its page, in its region, read once at or after the moment it was due. Due is `scheduledAt` for a batch, `sweepAt` for a page, and for a product page the moment its listing asked for it.
2. A price is shown with the time its answer arrived. Never a later time.
3. A price is not served as current after 72 hours, or after a recorded sale end.
4. A page also queues its next pages and product pages. That work is part of the obligation.

## Failure contract

1. A block (403, 429, 5xx, redirect, timeout, network, challenge, not JSON, under 80% parsed) stores nothing, backs the store off for 15 minutes, 1 hour, then 6 hours, and is not retried.
2. Any other failed read, a D1 error or an R2 error retries the message, up to 3 times.
3. A closed canary gate stores nothing.
4. A failure is logged and counted as it is now. A failed read never counts as fresh.

## Necessary and redundant

The rule reads the log of messages and calls. It does not know which code ran.

A call **covers** its products (batch) or its address and body (page). A canary call covers only the canary.
An answer is **valid** when the store sent a complete body. It still covers a product whose price the parser rejects, because main acknowledges that message and does not read again.
An answer is **lost** when the process died before the prices were saved.

A call is **redundant** when every product or page it covers already has another valid answer, not lost, from a call that started earlier and whose answer arrived at or after the due time. The earlier call may still be running when the later one starts. An answer that arrived but could not be saved, because D1 failed or a later part of the same message failed, is not lost. It was in hand.
Every other call is **necessary**, including a failed one and the repeat after a lost answer.

Each redundant call gets the cause of the delivery that made it: `schedule`, `late`, `concurrent`, `killed`, `tick`, `save`, `part`, `follow-up` or `backlog`.

## Bound

If a call has no other valid answer it is necessary, so no design may remove it without breaking the contract.
If one exists, the answer or its result was in hand somewhere, so 99% is not impossible by definition. It becomes impossible in practice if finding out costs more than the pass rule allows.
The report states how many repeats follow a lost answer. Those stay.

## Scenarios

Twelve hourly ticks from 23:07 to 10:07 UTC, then until the queue is empty. Two consumers, batches of 40, 5 seconds, 3 retries, as in production.
**Cold** starts with an empty database and bucket. **Warm** starts from the end of 24 clean hours on main, the same files for both.

- **clean**: no fault.
- **mixed**: 4% of messages delivered again 1 to 90 minutes later, 4% delivered to both consumers at once, 8 consumer batches killed, one cron tick run twice, one slot marker lost per batch store, the save fails for 3% of messages, one D1 outage of 3 minutes, one part of 10% of the Xbox messages with several parts answers 404, the follow-up send fails for 5% of pages that have follow-ups, every store answers 503 for 4 minutes once, and 0.2% of answers are cut short.
- **backlog**: consumers stop from 01:00 to 08:00, with 2% late duplicates.

One product in 400 always has a price the parser rejects. Prices change and sales start and end at seeded times.
These rates are chosen to give every cause enough calls to judge. They are not production rates. Production read 14% to 17% more messages than it wrote (`docs/cost-performance.md`), which includes ordinary retries, so that is a ceiling on what any fix saves there.

Assumed waits: store call 0.4 s median with a long tail, D1 8 ms to read and 15 ms to write, R2 25 ms to read and 60 ms to write, queue send 15 ms.

## Runs

Seeds 1 to 7. For each seed and scenario, main and the candidate run cold and warm on identical inputs, alternating which goes first.
Counts come from a virtual clock, so the same run must give the same log twice. That is checked.
CPU and elapsed time come from a separate run on the real clock, with a second copy of main as the noise.

## Pass rule

**Met** needs all of these.

1. Redundant calls fall by at least 99% in total in every seed, and by at least 99% for each cause over all seeds. A cause needs at least 300 redundant calls on main for its own claim, otherwise the count is shown and no percentage is claimed.
2. No obligation that main meets goes unmet, unless a store back-off explains it, and those are listed.
3. Every stored price equals the store's price at the time shown for it.
4. The share of products past their due read, at each hour, is not higher than on main. The 95th percentile of the time from due to saved is not more than 5% higher.
5. No new error, and no more retries or dropped messages than main.
6. In **clean** and in **mixed**, each of these is at most 5% above main: D1 rows read, D1 rows written, D1 trips, R2 writes, R2 reads, queue operations, and the total at list price.
7. CPU and elapsed time per message are at most 5% above main, or inside the distance between the two copies of main.
8. Main runs on the state the candidate leaves, and the other way round.

**Missed** when redundant calls stay above 1%, or behavior changes, or a cost moves elsewhere. **Inconclusive** when noise hides the answer.
A demonstrated bug on main is fixed with a failing replay, or gets an issue that says why not.
