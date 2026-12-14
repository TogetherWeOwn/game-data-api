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
