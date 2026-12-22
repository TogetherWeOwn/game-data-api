# Redundant price refresh calls (#389)

**Verdict: inconclusive.** The call target is met and the freshness contract holds. But changed prices show later when there are faults, and two limits stay inside the noise.

The private candidate removes 99.97% of the redundant upstream calls. Main made 78,380 of them in 112 pairs of runs, and the candidate made 26. The worst single pair is −99.74%, and every cause falls by at least 99.88%.

What keeps it from being a plain success:

- **A changed price shows later when there are faults.** The median goes from 140.5 to 149.8 minutes in warm runs (+6.6%, 95% interval 3.9 to 9.9%). The repeats are the cause. If each redundant call of main had returned the answer main already had, its median would be 149.3 minutes. The candidate differs from that by +0.3% (interval −1.0 to 1.6%), so it adds no delay of its own that I can measure, and no design can remove these calls and keep the earlier time. Without faults the difference is +0.1% warm and −0.0% cold.
- **Retries, overdue reads and the slowest waits are too noisy on the seven planned seeds.** Warm retries are +6.5%, and the overdue share is +2.8% warm and +6.0% cold, against a limit of 0%. The 95th percentile of the wait is −1.4% with an interval of −35.1 to 42.4%, against a limit of +5%. With seven more seeds and three draws of the network waits, warm retries are −1.7%, the overdue share is −0.8% warm and +2.0% cold, and the wait is −11.6%. The interval of the wait, −27.7 to 6.0%, still crosses its limit.

The plan calls a changed behavior a miss. I do not count the later prices as one, because the contract asks for one read after each due time, and the candidate keeps that. Read the verdict as missed if you do.

The candidate stored no wrong price and dropped no message. No cost rose by more than 1.2%, and either version runs on the state the other one leaves.

The candidate is not in this pull request. It changes files that other open pull requests change too, see [Scope](#scope).

## What was measured

A player request never reads a store. The hourly cron plans the reads, the queue delivers them, and `handleQueue` makes them. The replay runs the real `runScheduler` and `handleQueue` in workerd on local D1 and R2 against five synthetic stores. It makes 12 hourly ticks with two consumers, on a virtual clock. It uses no network and no real product.

| Option      | What runs                                                                                         |
| ----------- | ------------------------------------------------------------------------------------------------- |
| `main`      | `7dc07bd8`, unchanged                                                                             |
| `candidate` | The same source with the private patch. The pull request does not contain it, see [Scope](#scope) |

The [plan](plan.md) defines a redundant call, the freshness and failure contract and the pass rule. It was committed before the replay existed. The [judge](../../scripts/refresh-calls-judge.mjs) reads only the log of the calls, so it cannot tell which option ran.

What the runs include:

- **Different keys.** Each run reads about 2,500 different buckets and pages.
- **Expiry.** Reads that ask again because the last answer is older than the new due time stay. Over all runs main makes 111,174 of them and the candidate 112,938. Sales start and end at seeded times.
- **Concurrency.** In the mixed runs 4% of the messages reach both consumers at once, and one cron tick runs twice.
- **Failures and recovery.** In the mixed runs every store fails for four minutes and comes back. Main backs off 909 times and recovers 685 times, the candidate 872 and 635. A store can be blocked again before it recovers.

A call is redundant when every product or page it asks for already has a complete answer from an earlier call, and that answer arrived at or after the due time. A repeat after an answer that died with its process is necessary.

## Redundant calls

| Runs                                           | Pairs | All calls, main | Candidate | Change | Redundant, main | Candidate | Worst pair |
| ---------------------------------------------- | ----: | --------------: | --------: | -----: | --------------: | --------: | ---------: |
| Mixed faults, warm, seeds 1 to 7               |     7 |          24,025 |    19,899 | −17.2% |           4,526 |         1 |    −99.86% |
| Mixed faults, cold, seeds 1 to 7               |     7 |          35,084 |    28,779 | −18.0% |           6,536 |         3 |    −99.79% |
| Mixed faults, warm, seeds 8 to 14, three draws |    21 |          73,834 |    61,008 | −17.4% |          13,681 |         5 |    −99.85% |
| Mixed faults, cold, seeds 8 to 14, three draws |    21 |         106,739 |    86,591 | −18.9% |          19,923 |         4 |    −99.88% |
| No faults, warm                                |     7 |          25,309 |    24,873 |  −1.7% |             436 |         0 |      −100% |
| No faults, cold                                |     7 |          37,693 |    34,775 |  −7.7% |           2,923 |         0 |      −100% |
| Backlog, warm                                  |     7 |          25,817 |    23,194 | −10.2% |           2,646 |         1 |    −99.74% |
| Backlog, cold                                  |     7 |          38,335 |    33,012 | −13.9% |           5,354 |         2 |    −99.87% |

"Mixed" injects every fault of the plan, "backlog" stops the consumers for seven hours. Cold starts with an empty database, warm after 24 clean hours. The same faults hit both options at the same times.

| Cause                                                       |   Main | Candidate |  Change |
| ----------------------------------------------------------- | -----: | --------: | ------: |
| `tick`: The cron ran twice, or a slot marker was lost       | 18,779 |         0 |   −100% |
| `concurrent`: Both consumers got the message at once        | 13,965 |        11 | −99.92% |
| `late`: The queue delivered it again 1 to 90 minutes later  | 10,368 |         8 | −99.92% |
| `schedule`: Two sweeps planned the same page                | 12,518 |         0 |   −100% |
| `save`: D1 or R2 failed after the answer came               |  6,955 |         0 |   −100% |
| `killed`: Another message of a killed batch                 |  5,732 |         7 | −99.88% |
| `part`: One of several calls failed                         |  1,911 |         0 |   −100% |
| `follow-up`: Sending the next pages failed                  |  1,465 |         0 |   −100% |
| `backlog`: The same work was planned again during a backlog |  6,687 |         0 |   −100% |

Of the calls that remain, 17 read the last page of a PlayStation list, which has no follow-ups. The check row does not say which of two sweeps read it, so the candidate reads it again. The others are single Xbox pages and buckets.

Every part of the candidate is needed. In the warm mixed runs of seeds 1 to 7 main makes 4,526 redundant calls. Skipping what was already read leaves 859, leaving out the claims leaves 445, leaving out the kept answers leaves 436, and all three together leave 1.

## Freshness and failures

The plan's own seeds, change against main:

| Mixed faults, seeds 1 to 7, one draw |  Warm |   95% interval |          Range |  Cold |  95% interval |          Range |
| ------------------------------------ | ----: | -------------: | -------------: | ----: | ------------: | -------------: |
| Retries                              | +6.5% |   0.1 to 17.4% |  −1.0 to 44.4% | −3.4% | −6.1 to −1.5% | −10.8 to −0.2% |
| Overdue share of what was due, %     | +2.8% |   −1.6 to 6.1% |   −8.2 to 8.9% | +6.0% | −4.3 to 20.1% | −12.2 to 50.9% |
| Due to saved, p95 s                  | −1.4% | −35.1 to 42.4% | −49.8 to 92.9% | −0.3% |  −3.7 to 4.3% |   −5.7 to 8.4% |
| Price change to shown, median min    | +6.7% |   3.8 to 11.0% |   2.1 to 18.9% | +6.2% |  3.1 to 10.0% |   1.8 to 13.7% |

One seed makes the warm retries: a three-minute D1 outage caught 241 deliveries of the candidate and 70 of main in seed 4. The other six seeds are +2.0% together.

All seeds and draws:

| Mixed faults, all 14 seeds and three draws | Main, warm | Candidate |  Change |      95% interval | Main, cold | Candidate |  Change |      95% interval |
| ------------------------------------------ | ---------: | --------: | ------: | ----------------: | ---------: | --------: | ------: | ----------------: |
| Complete answers                           |    144,909 |   119,190 |  −17.7% |   −19.1 to −16.0% |    210,859 |   171,246 |  −18.8% |   −20.6 to −17.2% |
| Retries                                    |     22,170 |    21,802 |   −1.7% |      −3.6 to 0.4% |     25,923 |    24,152 |   −6.8% |    −14.2 to −1.6% |
| Dropped messages                           |          0 |         0 |    same |                   |          0 |         0 |    same |                   |
| Back-offs                                  |        441 |       421 |   −4.5% |     −7.0 to −2.0% |        468 |       451 |   −3.6% |      −7.3 to 0.2% |
| Overdue share of what was due, %           |      15.36 |     15.24 |   −0.8% |      −5.3 to 4.1% |      12.98 |     13.24 |   +2.0% |     −5.2 to 11.5% |
| Saved more than an hour after due          |      6,563 |     6,318 |   −3.7% |      −9.7 to 2.6% |     33,699 |    30,546 |   −9.4% |    −14.7 to −4.1% |
| Due to saved, median s                     |       52.5 |      50.2 |   −4.3% |     −5.1 to −3.5% |      176.6 |     173.6 |   −1.7% |    −20.3 to 18.9% |
| Due to saved, p95 s                        |    12685.5 |   11207.9 |  −11.6% |     −27.7 to 6.0% |     7185.6 |    7187.3 |   +0.0% |    −12.3 to 13.9% |
| Price change to shown, median min          |      140.5 |     149.8 |   +6.6% |       3.9 to 9.9% |      135.3 |     142.5 |   +5.3% |       3.0 to 7.8% |
| … without the redundant answers            |      149.3 |     149.8 |   +0.3% |      −1.0 to 1.6% |      142.9 |     142.5 |   −0.3% |      −1.7 to 1.2% |
| Price change to shown, p95 min             |      326.8 |     332.8 |   +1.8% |       0.4 to 3.9% |      327.2 |     333.7 |   +2.0% |       0.4 to 4.0% |
| Age of shown prices, mean min              |      196.6 |     197.8 |   +0.6% |      −1.1 to 2.0% |      201.9 |     203.1 |   +0.6% |      −0.9 to 1.9% |
| Prices stored at the end                   |  2,046,114 | 2,046,114 |   +0.0% |       0.0 to 0.0% |  1,990,418 | 1,987,163 |   −0.2% |      −0.6 to 0.2% |
| Wrong stored prices                        |          1 |         0 | −100.0% | −100.0 to −100.0% |          1 |         0 | −100.0% | −100.0 to −100.0% |

"Overdue" is the share of buckets and pages not read since they were last due, over the twelve hourly samples. "Price change to shown" starts when the synthetic store changes a price. The row under it gives each redundant call the answer that was already in hand. The 95th percentile of the wait moves in steps, because a read that a back-off drops returns at its next due time, three or six hours later. Single pairs range from −65.2% to +452.5%.

Without faults, and in a backlog:

| Change against main               | No faults, warm | No faults, cold | Backlog, warm | Backlog, cold |
| --------------------------------- | --------------: | --------------: | ------------: | ------------: |
| Overdue share of what was due, %  |           −6.8% |           −8.5% |         +0.0% |         −1.0% |
| Due to saved, median s            |           −3.5% |          −15.0% |         −3.6% |        +27.9% |
| Due to saved, p95 s               |           −1.4% |           −0.9% |         +0.0% |         +0.0% |
| Price change to shown, median min |           +0.1% |           −0.0% |         +0.5% |         +0.5% |
| Age of shown prices, mean min     |           +0.0% |           +0.1% |         +0.4% |         +0.4% |

The cold backlog median rises only because main asks for about 380 product pages twice in each run, and the second request waits about two minutes. With each page counted once per sweep, the candidate's median is 5% to 11% lower in every seed.

Main met 397,974 obligations. The candidate missed 3,710 of those, and main missed 3,381 that the candidate met. A store back-off explains all but 43 of the first group. [unmet.tsv](unmet.tsv) lists each of those with its reason: 28 because the candidate had read the new price before main did, 13 because only a redundant call of main asked for the page, 1 because a back-off dropped the page before it, 1 because the candidate had read the list just before the price changed.

Every logged error comes from an injected fault. The candidate has two new log events for its own failed saves, 1,339 for a claim and 135 for a kept answer. All of them are in the mixed runs.

## Costs

| Change against main | No faults, warm | No faults, cold | Mixed, warm | Mixed, cold | Backlog, warm | Backlog, cold |
| ------------------- | --------------: | --------------: | ----------: | ----------: | ------------: | ------------: |
| D1 round trips      |          −30.1% |          −31.2% |      −31.8% |      −29.9% |        −32.7% |        −33.2% |
| D1 rows read        |           −1.1% |           −3.3% |       −5.8% |       −6.2% |         −6.1% |         −7.6% |
| D1 rows written     |           +0.3% |           −0.0% |       +0.9% |       −0.2% |         −0.4% |         −0.2% |
| R2 writes           |           −0.3% |           −1.0% |       −1.8% |       −4.4% |         −0.8% |         −1.7% |
| R2 reads            |           −2.0% |          −10.0% |       −7.5% |      −10.0% |         −7.5% |        −14.5% |
| Queue operations    |           −1.9% |           −7.7% |       −0.7% |       −6.5% |         −2.9% |         −8.4% |
| Total at list price |           −0.0% |           −0.3% |       −0.2% |       −0.7% |         −0.9% |         −0.6% |

CPU per message is 0.0% against main at the median of nine rounds, and elapsed time is +0.1%. A second copy of main differs from main by +4.2% and +4.3%. Single rounds range from −17.5 to 21.7%, so this rules out a large cost and not a small one.

## Pass rule

| Limit in the [plan](plan.md#pass-rule)                    | Measured                                                                                                                   | Result                                                   |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| 1. Redundant calls −99% in every seed and for every cause | Worst pair −99.74%, worst cause −99.88%                                                                                    | Met                                                      |
| 2. No obligation lost without a back-off                  | 43 of 397,974 have another reason. The candidate never had to read 42 of those pages, and a back-off explains the last one | Met, if you accept the reasons in [unmet.tsv](unmet.tsv) |
| 3. Every price true at the time shown                     | 0 wrong in 112 runs of 42,440 to 48,717 prices each. Main has 4                                                            | Met                                                      |
| 4. Overdue share not higher, p95 wait at most +5%         | Seeds 1 to 7 warm: +2.8% and −1.4%. Cold: +6.0% and −0.3%. All 14 warm: −0.8% and −11.6%                                   | Inconclusive                                             |
| 5. No new error, no more retries or drops                 | Seeds 1 to 7: +6.5% retries warm, −3.4% cold. All 14 warm: −1.7%. No drops. The only new log events are the two above      | Inconclusive                                             |
| 6. No cost above +5%                                      | At most 1.2%                                                                                                               | Met                                                      |
| 7. CPU and elapsed time at most +5%                       | 0.0% and +0.1%                                                                                                             | Met                                                      |
| 8. Each version runs on the other's state                 | Seeds 1 to 3, both directions and side by side                                                                             | Met                                                      |

## Bound

The target is possible under this contract. A call is only redundant when an answer was already in hand, and the candidate finds that answer in the check row, a claim or a kept copy.

Some repeats have to stay. 241 answers on main died with their process before anything was saved, so reading again is the only way to have a price.

## What the candidate does

1. A message whose products or page were read at or after its due time is acknowledged without a call.
2. A queue batch claims its reads in one D1 row. Another batch with the same read waits for it, at most five minutes.
3. A delivery that fails after the store answered keeps the answer in R2 for 75 minutes, until the next hourly plan has run. The next delivery reads only what is missing. An answer that could not be used is never kept.
4. When two sweeps want the same page at the same tick, it is planned once.
5. A price carries the time of its own answer.

It adds one table and no setting.

## Rollback

Three seeds each ran twelve more hours of one version on the state the other one left after a mixed run. Every obligation was met, no price was wrong and nothing was dropped. With one consumer on each version, as during a deploy, the same holds without faults. The old version keeps making its own repeats until it is gone.

A rollback needs no migration. Main ignores the new table and reads the new entries in the check row as "never confirmed".

## Defects found on main

**A large bucket gives every price the time of its last call.** Steam and Xbox read a bucket in up to three calls, and `refreshBucket` stores all of it with the arrival time of the last one. A price that changed between two calls is then shown as read after the change. The gap is the time between the calls. The audit finds 4 such prices on main over all runs and none on the candidate, and a test with 101 Steam products fails on main by one second. [#391](https://github.com/TogetherWeOwn/game-data-api/issues/391) tracks it. The fix waits because it is in `src/prices/refresh.ts`, which #343, #346 and #370 change.

**Gamesplanet reads one feed eight times.** The feed has no pages, so each region plans eight parts of the same address and downloads it for each part. That is 28 repeats in each 12-hour sweep, 56 a day. The five replayed stores do not include Gamesplanet. A test of the candidate shows one call for the eight parts. The fix stays with #389, because it needs the same kept answers.

**One outage can count as two blocks.** When both consumers get a 503 from the same store at the same moment, the store backs off for one hour instead of 15 minutes. It happens in both options. In seed 8, second draw, it left the candidate 3,510 Xbox prices short at the end of a cold run. The other 41 cold mixed pairs together store the same number of prices to within 0.02%, and single pairs differ by −0.9% to +1.5%. [#392](https://github.com/TogetherWeOwn/game-data-api/issues/392) tracks it. A fix would change the failure contract this experiment holds fixed.

## Scope

I compared every planned path with the files of all 9 open pull requests, all pages, 138 files. These overlap:

| Path of the candidate             | Also changed in  |
| --------------------------------- | ---------------- |
| `src/prices/refresh.ts`           | #343, #346, #370 |
| `src/stores/psn/adapter.ts`       | #370             |
| `test/refresh.test.ts`            | #346, #370       |
| `test/steam-sale-opening.test.ts` | #343, #346       |

So this is a measurement only. The patch stays private, SHA-256 `4832cd2e0409d396ce9266db4194b8cdf49c3037c28a8741848278860bfa1b39`. This pull request adds only new files under `evidence/refresh-calls` and `scripts`.

## Gaps

- The redundant share is a property of the faults in the replay, not of production. Production read 14% to 17% more messages than it wrote, and that includes ordinary retries, so it is a ceiling on what the candidate saves there.
- Five stores plan one address for several regions, for example the Ubisoft page that holds the search key. That is at least 228 repeats a day. The plan counts each region apart, so no number here includes them, and the candidate does not remove them.
- The Xbox seed and the subscription refresh are not covered. They read about once a day.
- Stores whose listing is only a signal keep no check row for a product page, so a late copy of such a page still reads.
- A batch that waits for another one holds one of the two consumers. The wait has a limit of five minutes.
- D1 and R2 are local. Their CPU, locks and failures in production are not measured.
- A kept answer can be up to 75 minutes old when a block delays its retry. It is shown with its true time.
- The replay does not measure how often production repeats a call. The logs of a day would tell.
- No price in the replay gets older than 11.8 hours, so the 72-hour limit is never reached. The candidate does not change the code that reads prices.

## Reproduce

Base `7dc07bd8f237478bd493aa8f31e3583c868d85e3`, still `main` at the last check. Node 24.22.1, one machine with 4 vCPU and 8 GB. The seeds are 1 to 7 as planned, and 8 to 14 added after I had seen the first seven.

```bash
R="node scripts/benchmark-refresh-calls.mjs"
$R cold
for s in $(seq 14); do $R prepare --seed $s; done
$R run --seed 1 --waits 0 --out runs.jsonl --logs logs   # --scenarios clean,mixed,backlog --states cold,warm
$R timing --seed 1 --rounds 9 --out timing.jsonl         # alone on the machine
$R rollback --seed 1 --out rollback.jsonl
$R report --in runs.jsonl
$R unmet --in runs.jsonl --logs logs
node --test scripts/refresh-calls.node.mjs
```

`candidate` is the working tree. Without the private patch that is main itself, and then both options give the same log, which I checked for seeds 1 and 2. The ablation needs the patch with one part switched off. The replay runs on a virtual clock. All 112 pairs ran again after the last change to the replay's counting, and all 224 log hashes match.

| File                                                                                             | Holds                                                                                                                           |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| [plan.md](plan.md)                                                                               | Contract, definitions, scenarios and pass rule, committed before the replay existed                                             |
| [decisions.tsv](decisions.tsv)                                                                   | Every later decision, including my corrections to the replay                                                                    |
| [runs.jsonl](runs.jsonl)                                                                         | One row for each run and each comparison                                                                                        |
| [ablation.jsonl](ablation.jsonl), [timing.jsonl](timing.jsonl), [rollback.jsonl](rollback.jsonl) | The other runs, from before the last change to how waits are counted. The report uses only their calls, times and stored prices |
| [unmet.tsv](unmet.tsv)                                                                           | Obligations only main met, without a back-off                                                                                   |
