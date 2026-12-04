# US subscription memberships

The existing internal API key can read both routes. Region defaults to `US`.

| Service parameter | Plans | Platforms | Refresh |
| --- | --- | --- | --- |
| `game-pass` | `pc`, `ultimate` | `pc`, `xbox-one`, `xbox-series` | Every six hours |
| `ea-play` | `ea-play`, `ea-play-pro` | `pc` (EA App) | Daily |
| `ubisoft-plus` | `premium`, `classics` | `pc` (Ubisoft Store) | Daily |
| `ps-plus` | `extra`, `premium` | `ps4`, `ps5` | Daily |
| `apple-arcade` | `arcade` | `iphone`, `ipad`, `mac`, `apple-tv` | Daily |

- `GET /v1/subscriptions/{service}/games?region=US` returns `{ data, next }`. Supply `platform` to filter and use `next` as `cursor` with the same service and platform. Continue until `next` is null.
- `GET /v1/games/{id}/subscriptions?region=US` returns `{ data }` for a Game Data API UUID and follows catalog merges. An existing game can have an empty `data` array.

A row records one store ID, plan and platform. Multiple editions can map to the same `game_id` and `igdb_id`. Use `igdb_id` as the TWO web join key and deduplicate by game, service, plan and platform for filters. Credit IGDB.com for the join identifier. Use `source_url` for storefront attribution. PlayStation concept IDs and streaming support appear when the source reports them. `first_seen` starts the current membership period. `last_verified` is the latest successful storefront observation for the row.

PlayStation Premium includes Extra's Game Catalog and Ubisoft+ Classics, plus the Classics Catalog. The Xbox Ultimate scope covers console. Ubisoft+ uses PC membership from the US Ubisoft Store.

The hourly cron queues due snapshots. An incomplete refresh retains every row from the last successful refresh. Each accepted snapshot commits in one D1 batch, including removals. Drops of more than half of a plan and platform's rows require investigating storefront completeness before another snapshot can take over. Queue logs include a bounded result or validation error. Query `unmatched_subscription_memberships` in the environment's D1 to inspect observed IDs awaiting a verified catalog mapping. Apple IDs join from exact App Store URLs or numeric App Store IDs in catalog evidence.

To roll back the runtime, release the previous Worker code through protected CI and keep the additive migration in place. The previous Worker ignores the subscription tables and views. Rehearse any schema restore on an isolated D1 database before using a production recovery point.
