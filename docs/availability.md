# Store availability and release dates

Look up a game's Game Data API ID with `GET /v1/games/external/steam/1091500` or `GET /v1/games/external/xbox/BX3M8L83BBRW`. Use the returned `data.id` in the routes below. Historical catalog IDs resolve to the current game. Product coordinates use the same store, namespace and ID as product relationships.

| Route | Plans | Result |
| --- | --- | --- |
| `GET /v1/games/{id}/platforms` | All keyed plans | Store products with observed listings and a store link. The `platforms` array lists platforms identified by the storefront. |
| `GET /v1/games/{id}/availability` | Starter, Pro and Business | Release and purchase states for a store product, market and platform. The optional `store`, `market` and `platform` query parameters restrict results. |
| `POST /v1/games/availability` | Starter, Pro and Business | Store product purchase states for up to 100 games in one market, including products with price observations and no platform evidence. |

Send `{"ids":["<catalog game ID>"],"market":"us"}` to the batch route. Each item includes the requested `id`, the canonical `game_id` and the observed store products in `availability`. The batch accepts the prices API's region codes. A product omitted from the requested market has unknown availability. A valid game with no observations has an empty list. Malformed and unrecognized game IDs return a per-item error.

For a specific market and platform, pass `?store=steam&market=jp&platform=windows`. The current platform codes are `windows`, `macos`, `linux`, `xbox-one` and `xbox-series`. Market codes match the prices API's case-sensitive region codes. A game with no matching storefront evidence returns `coverage: "unknown"` and an empty list. When there is store evidence, `coverage` is `observed` even if an individual status is unknown.

Discovery includes historical platform evidence and store products whose latest price observation in at least one market records a listing. Check regional availability for purchase status. The `regionalAvailability` field in `GET /v1/plans` shows which plans can access this detail.

The batch rows and each platform row's `purchase` object report a purchase state, `last_observed_at` and the store name and URL in `source`.

| Purchase state | Evidence |
| --- | --- |
| `available` | A fresh directly observed price for the exact store product and market. A confirmed zero price counts. Platform rows additionally require recent evidence that the store listed the product on that platform. |
| `not_sold` | An explicit regional Steam negative or a storefront observation of delisting for the exact market and platform. |
| `unknown` | The observation is inconclusive, missing a price or stale. A product omitted by a listing does not establish that it is unavailable. |

| Status | Evidence |
| --- | --- |
| `available` | The store listed this product for this platform within the past 30 days and its exact market has a fresh, directly observed price. A confirmed zero price counts. |
| `upcoming` | A storefront explicitly showed the product as upcoming within the past 72 hours. An exact release time supplied by the store ends the upcoming status when it passes. |
| `delisted` | The storefront explicitly recorded removal. A newer confirmed price makes this unknown until there is fresh platform-specific evidence. |
| `unknown` | The evidence is inconclusive, including missing or stale prices and expired platform observations. |

`checked_at` records when the storefront observation was made. `release` can contain a calendar `date` or an exact `time`, each with its own source. A date-only observation has no implied time of day. A time includes the source's UTC offset, and separate markets can have different dates. A reviewed official publisher announcement can supply a date for the exact product, market and platform. Its announcement is linked as the source of that date. Store observations determine status, and product relationships leave availability attached to the original product.

## Initial verified coverage

The first rows are curated from official public store data checked on 2026-12-04. The availability API joins this evidence to the current catalog mappings and uses the existing store price feed to confirm purchase availability. The fixture suite exercises the remaining states and date formats.

- Steam Cyberpunk 2077, app `1091500`, reports Windows and macOS support in the US and Japan. The store's December 9, 2020 date is for the original Windows release. [US app details](https://store.steampowered.com/api/appdetails?appids=1091500&cc=us&l=en) · [Japan app details](https://store.steampowered.com/api/appdetails?appids=1091500&cc=jp&l=en) · [Publisher's macOS platform announcement](https://steamcommunity.com/games/1091500/announcements/detail/1805431065307946)
- Microsoft's US Display Catalog for Cyberpunk 2077, product `BX3M8L83BBRW`, identifies support for both console generations and includes a purchase SKU. [US Display Catalog](https://displaycatalog.mp.microsoft.com/v7.0/products?bigIds=BX3M8L83BBRW&market=US&languages=en-us) · [Xbox listing](https://www.xbox.com/en-US/games/store/_/BX3M8L83BBRW)
