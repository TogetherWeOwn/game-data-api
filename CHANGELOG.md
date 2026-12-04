# Changelog

## Release 7

The official Steam chart list routes, `GET /v1/charts/steam-most-played` and `GET /v1/charts/steam-top-sellers`, now return HTTP 410 with the error code `chart_list_retired`.

Use your API key with `GET /v1/games/{id}/rank` and read `data.charts` for one game. Each position includes the Steam chart date, rank, source name and source link. Resolve a Steam app ID to a catalog game ID with `GET /v1/games/external/steam/{externalId}`.

Use `GET /v1/charts/global-top` and `GET /v1/charts/global-trending` for the Game Data API's Global lists.
