# #386 plan, written before any measurement

Base `7dc07bd8f237478bd493aa8f31e3583c868d85e3`. One Boat machine of the default size. Synthetic data only.
The commit that adds this file also adds the workload and the hand labels. It comes before every measurement and every prototype.

## What the matcher is

A store listing arrives, and the matcher says which catalog game it is, or that it cannot tell.
The code is `resolveCatalogMatches` in `src/stores/catalog-map.ts`, reached through `linkResellerProducts` and, after a slug step (`matchProduct`), through `linkStoreProducts`.
Name search (`GET /v1/games?q=`) returns a list for a person to pick from and decides no identity, so it is outside this experiment.

## Contract a faster matcher must keep

1. **Same answer.** For any hints, the same `mapped` entries (game and method) and the same `ambiguous` entries (title and sorted candidates).
2. **Order of evidence.** Store ids decide over titles. Then the title as written (and its slug, unless the hint is `exactTitle`), then the cleaned title, then the title without its edition. A tie between games goes to the one on the store's platform, and only when the platforms of every tied game are known.
3. **It does not guess.** Two or more games left is `ambiguous`. More than 8 is neither mapped nor listed.
4. **Merges.** A merged record leads to the end of its chain, up to 32 steps. A loop maps nothing.
5. **Live catalog.** An answer reflects the catalog as it is when the page is linked. A link drops as soon as its name becomes ambiguous.
6. **Errors.** A failed read rejects, and nothing is published.
7. **Privacy.** No title, hint or product id reaches a log or a new table.

Region is not an input of the matcher. The labels still hold region cases, to count what it does with them.

## Expected identities

Labels never come from the matcher or from code it uses.

- `labels.json` holds cases labeled by hand, with the reason for each.
- `scripts/catalog-match-world.mjs` picks a release first and writes the store listing from it. The label is the release it picked.

Each label names the release the listing sells (or none, when the catalog lacks it) and says whether the listing holds enough evidence to know. Counts per group:

- **False match.** Mapped to a game that is not that release.
- **Missed match.** Enough evidence, right release in the catalog, not mapped.
- **Held.** Not enough evidence and not mapped. This is right.

## Workload

About 110,000 catalog rows, written by the real importers: IGDB games, and Steam and GOG records merged into them.
Six kinds of page, sizes from the store adapters. The two pages of 400 are the largest chunk the linkers send.

| Page     | Like                          | Products | Evidence                                                             |
| -------- | ----------------------------- | -------: | -------------------------------------------------------------------- |
| `ids`    | Green Man Gaming, Gamesplanet |      400 | Steam id on most, title otherwise                                    |
| `titles` | Fortuna, Discover Games       |      400 | Title, slug allowed                                                  |
| `exact`  | GamersGate                    |       90 | Exact title                                                          |
| `store`  | Fanatical                     |      100 | Slug and parent slug first, then exact title                         |
| `small`  | EA                            |       20 | Exact title                                                          |
| `hard`   | none                          |      100 | Only namesakes, remasters, editions, bundles, regions, missing games |

The shares of each kind of listing are assumptions. They are in the world script.

## Claim to test

The matching time summed over the six pages is at least 10 times lower than base, **warm and cold**, with **0, 5 and 40 ms** added to each D1 round trip.

- Time runs from the request to the answer, minus an empty request. It holds everything up to the publish batch, which is replaced by a stub that keeps what would be written.
- **Warm:** repeated pages in a running process. **Cold:** the first page in a new process, database not in the page cache.
- **0 ms** is local D1. **5 ms** is a Worker near the database: the repo measured 8 ms for a whole game lookup from Paris. **40 ms** is the difference between `/v1/health` and `/v1/plans` in production. Both are in `docs/cost-performance.md`.

## Decision rule

1. **Identity is a gate.** One different answer from base, or one more false or missed match in any group, fails the option.
2. **Bound first.** Let `T` be base round trips for a page, `S` its local time, and `s` the local time of one round trip that does only the index seeks every answer needs. For every delay `R`, `(T*R + S) / (R + s)` stays below the larger of `T` and `S/s`. If that is under 10, no design that asks D1 about the page can pass.
   A design that keeps the catalog in Worker memory can avoid the round trip when warm. It must load the catalog when cold, so the cold claim decides it.
3. **Pass:** the lowest of the paired runs is at least 10 in all six combinations (warm and cold, three delays).
4. **Miss:** the bound rules it out, or the highest paired run is under 10 in any combination.
5. **Uncertain:** anything else, or two copies of base differ by more than 10%.
6. **Costs count.** An option that passes 1 to 3 still misses if it raises CPU, D1 rows read or written, database bytes, Worker memory, the full link step or a catalog import page by more than 5% and by more than two copies of base differ.

## Noise controls

A second copy of base runs beside the others. The options take turns request by request, in rotated order, on identical copies of one database. Seven seeds, each with its own catalog and pages. CPU is the time of every thread of the process. Every timed answer is checked against the first answer for its page.
