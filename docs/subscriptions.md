# US subscription memberships

The existing internal API key can read both routes. Region defaults to `US`.

| Service parameter | Plans                    | Platforms                           | Refresh         |
| ----------------- | ------------------------ | ----------------------------------- | --------------- |
| `game-pass`       | `pc`, `ultimate`         | `pc`, `xbox-one`, `xbox-series`     | Every six hours |
| `ea-play`         | `ea-play`, `ea-play-pro` | `pc` (EA App)                       | Daily           |
| `ubisoft-plus`    | `premium`, `classics`    | `pc` (Ubisoft Store)                | Daily           |
| `ps-plus`         | `extra`, `premium`       | `ps4`, `ps5`                        | Daily           |
| `apple-arcade`    | `arcade`                 | `iphone`, `ipad`, `mac`, `apple-tv` | Daily           |

- `GET /v1/subscriptions/{service}/games?region=US` returns `{ data, next }`. Supply `platform` to filter and use `next` as `cursor` with the same service and platform. Continue until `next` is null.
- `GET /v1/games/{id}/subscriptions?region=US` returns `{ data }` for a Game Data API UUID and follows catalog merges. An existing game can have an empty `data` array.

A row records one store ID, plan and platform. Multiple editions can map to the same `game_id` and `igdb_id`. Use `igdb_id` as the TWO web join key and deduplicate by game, service, plan and platform for filters. Credit IGDB.com for the join identifier. Use `source_url` for storefront attribution. PlayStation concept IDs and streaming support appear when the source reports them. `first_seen` starts the current membership period. `last_verified` is the latest successful storefront observation for the row.

PlayStation Premium includes Extra's Game Catalog and Ubisoft+ Classics, plus the Classics Catalog. Xbox Ultimate covers console games with per-title entitlement evidence, including Xbox's bundled EA Play. When Emerald browse skips a product, Xbox checks the listing in another sort order. It stops when an order returns every product, or when the second order returns the same products as the first and at most one is unaccounted for. Xbox can count a product that no order returns, and nothing in its listings names that product. A platform with such a gap publishes as incomplete, so games that leave Game Pass stay listed with their last verification time until a later refresh returns every product. Ubisoft+ uses PC membership from the US Ubisoft Store.

The hourly cron queues due snapshots. Each accepted refresh commits in one D1 batch. Only a complete refresh can remove rows. When Xbox finds at most one unresolved product per platform, the refresh records verified observations and retains unobserved rows with their previous verification times. This also applies when different incomplete traversals add up to the total without confirming a complete set. `/v1/health` reports that service as `incomplete`. Any service whose last accepted refresh is more than two refresh intervals old (12 hours for Game Pass, 48 hours for the others) reports `stale`, whatever its other state. A failed refresh keeps the last accepted rows and their verification times. A drop of more than half of a plan and platform's rows requires an identical membership set on a full refresh at least 30 minutes later. Queue logs record validation errors. Query `unmatched_subscription_memberships` in the environment's D1 to inspect observed IDs awaiting a verified catalog mapping. Apple IDs join from exact App Store URLs or numeric App Store IDs in catalog evidence. The migration advances the next idle IGDB crawl to seed those links. App Store IDs are available through the Apple Arcade membership routes.

One PlayStation concept ID can cover several editions of a game, and sometimes different games. The catalog links each concept ID to a single game, which can be a premium edition or a remaster. A PS Plus SKU therefore maps to a game in one of two ways:

- The catalog links the SKU itself to the game. This link decides, even when PlayStation lists the SKU under two concepts or the concept's game is another edition.
- The catalog links the SKU's concept to the game, and PlayStation's title for the SKU is the game's title. The comparison ignores case, spaces, basic punctuation, trademark signs, platform tags such as `PS4 & PS5` or `PS1 Emulation`, and an ending `Standard Edition`. A final Roman numeral that is its own word equals its digits, so `Outlast 2` matches `Outlast II`. This covers 2 to 20, except the single letters `V` and `X`, which can be part of a name. Every other word must match, so a concept link never gives a standard SKU an Ultimate Edition or another sequel.

Any other SKU stays unmapped. A SKU also stays unmapped when its own link and a concept link with a matching title name different games, or when it has no link of its own and PlayStation lists it under two concepts.

`store_id` is always the SKU. The refresh stores the title in `title_key`, so rows from before migration 0057 map through their concept after the next daily PS Plus refresh. For PS Plus, query `unmapped_subscription_memberships` to list the SKUs left out. The older `unmatched_subscription_memberships` view ignores concept IDs, so it reports almost every PS Plus SKU.

To roll back the runtime, release the previous Worker code through protected CI and keep the additive migration in place. The previous Worker reads the older `verified_subscription_memberships` view, which migration 0057 leaves in place. Migration 0033 stores App Store claims in `app_store_game_ids`, outside the general catalog mappings read by the previous Worker. Competing claims for the same App Store ID stay unmatched until the catalog evidence resolves them. Rehearse any schema restore on an isolated D1 database before using a production recovery point.

## EA Play write pilot

The protected deploy sets `EA_SUBSCRIPTION_WRITE_PILOT` to `off` by default. With the pilot on, a complete US EA Play refresh advances the service's verification time and writes only added, changed, or removed memberships. Both keyed routes use that service verification time for the complete snapshot. `first_seen` still comes from each membership row.

Deploy with the pilot off first. Record a complete daily EA Play `queue_done` outcome in `full` mode and retain the compatible Worker build for rollback. After the protected pilot deploy, compare the next complete daily `changes_only` outcome against the full run. Record each slot, the observed, upserted, and removed counts, and D1's reported rows read and written. Equal observation counts alone do not establish matched inputs. For an unchanged pilot slot, zero upserts and removals also establish membership parity with the previous snapshot. Check that the keyed service listing and per-game reads agree on the new verification time and preserve the first-seen times for retained memberships.

For rollback, set the pilot to `off` and redeploy the compatible Worker through protected CI. Its reads continue to use the service verification time. The next accepted complete refresh writes that verification time to each membership row again. Confirm the full-mode refresh before returning to a build that reads the raw membership verification time.
