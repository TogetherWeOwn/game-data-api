# Changelog

## Unreleased

Every public page links to the status page in its footer while the status page is open. The coverage guide now lists which stores are live and which await launch, using the same rule as the status table. The docs and the OpenAPI store parameter note that not every store is live yet.

A link to the home, pricing, docs, coverage, MCP, Steam Winter Sale, status, About or API Terms page now shows a titled preview card with an image on directories, forums and chat apps, and every public page has a favicon. The sitemap lists the status, About and API Terms pages.

A Steam game with a verified price-alert rule is now read every four hours in the rule's region, so a Pro or Business webhook fires within about four hours of a store price change instead of up to a day.

Starter, Pro and Business responses include `steam_trend` on Steam ranks and blended Global entries. It reports trend direction, sample count, how many of the previous seven UTC days were observed, and when the latest Steam sample was collected. Rank movement is available alongside these fields.

## Release 7

The official Steam chart list routes, `GET /v1/charts/steam-most-played` and `GET /v1/charts/steam-top-sellers`, now return HTTP 410 with the error code `chart_list_retired`.

Use your API key with `GET /v1/games/{id}/rank` and read `data.charts` for one game. Each position includes the Steam chart date, rank, source name and source link. Resolve a Steam app ID to a catalog game ID with `GET /v1/games/external/steam/{externalId}`.

Use `GET /v1/charts/global-top` and `GET /v1/charts/global-trending` for the Game Data API's Global lists.
