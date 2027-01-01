# TWO shared examples

`examples.json` (sha256 `59bb2644f7a861d9b9148bcdb1e227284059ead0cde04d91d82841a0b299fede`) is the one invented example set that Game Data API serves and that TWO Web and TWO Bot check against. Use it unchanged. Every game, identifier, price and time in it is invented, and it holds no member data. `test/two-examples.test.ts` seeds it into local D1 and reads it back through the Worker.

## Selecting an offer

A selection is `gameId` + `store` + `productId` + `region`. The `edition` and `platform` in the file belong to that `productId`. The API carries them on the offer only when the game's catalog entry supplies them (`display_metadata.offer_identity`, matched by store, product and region); `test/two-examples.test.ts` seeds them that way. Without that, the offer has no `edition` or `platform`, so never guess them.

- Find the offer in `GET /v1/games/{gameId}/prices?region=us` by `store` and `productId`.
- Never select by name. Cases A–D and case E are both called "Drift Vale".
- Never use `summary[].lowest` for one edition. It picks the cheapest offer of the whole game, which is case A's free standard PC offer.

## Price state

Read the state from the selected offer:

| State     | API offer                                              | Cases       |
| --------- | ------------------------------------------------------ | ----------- |
| `free`    | `status: "priced"`, `price.finalMinor: 0`              | A           |
| `priced`  | `status: "priced"`, `price.finalMinor > 0`             | B, E, Steam |
| `missing` | `status: "no_price"` or `"unavailable"`, `price: null` | C           |
| `expired` | `status: "stale"`, `price: null`                       | D           |

A null `price` is never $0. `expected.expiresAt` is the first instant the API reports the quote as `stale`. The API does not return it, so read it from this file.

## Steam alert and missing app ID

`alert.updates` lists two observations of one US Steam app in order: $24 at 09:00 UTC, then $20 at 12:00 UTC, at `thresholdMinor` 2000. `GET /v1/prices/steam/{productId}/history?region=us` returns both, newest first. The source has no edition, so `edition` is null.

`missingAppId` is an app ID the catalog does not know. `GET /v1/games/external/steam/{productId}` answers 404 `game_not_found`, and `GET /v1/prices/steam/{productId}?region=us` answers 404 `not_tracked`. Treat both as `missing`.

## Replay price history offline

Run with Node.js 24 from the repository root. The first run compares six observations. The second stops before the December 1 export arrives and reports that date as uncovered for B and D.

```sh
node scripts/check-price-history.mjs test/fixtures/two/price-exports.json test/fixtures/two/price-labels.json
node scripts/check-price-history.mjs test/fixtures/two/price-exports.json test/fixtures/two/price-labels.json 2026-12-03T01:00:00.000Z
node --test scripts/check-price-history.node.mjs
```

- `price-exports.json` groups the `{gameId, history}` responses in `test/two-history.test.ts` by UTC day. Each page records the request's exclusive `before` in epoch milliseconds. Start at the following midnight and follow `history.next` until the day is covered. Ignore older rows on the last page. The Steam bulk drop file alone cannot supply this history.
- `exportedAt` is the fixed read time for all pages in a file. The plan's history depth applies at that instant even when `next` is null. Only files delivered by `asOf` count. The optional last argument overrides that cutoff. All timestamps use UTC with milliseconds.
- `price-labels.json` gives the requested dates (inclusive `from`, exclusive `until`) and independently written sequences by case A–E or `alert`. Each tuple holds observation time, status, currency, initial minor units, final minor units and sale end. December 1 follows the PC and console changes in the shared rehearsal. December 2 adds an explicit missing price and a free offer.
- Compare observations only. An empty day is unknown. A sale that ended later remains a historical observation. Never carry the quote through an unobserved hour or past its sale end. Each case uses the currency and exact selection from `examples.json`.

The command prints one JSON line. Exit 0 means the sequences match. Exit 1 shows the first differing entry per case. Exit 2 indicates invalid input or usage. Exit 3 skips comparison and lists uncovered intervals with exclusive ends. A missing page leaves the older part of the day uncovered. An ambiguous observation invalidates its daily series.
