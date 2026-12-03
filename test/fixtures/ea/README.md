Live responses from drop-api.ea.com (the JSON API behind www.ea.com's store pages), read
2026-12-02 ~20:05Z during EA's sale. Region via `override-country-code`. Trimmed: images,
descriptions and media removed; listing pages cut to a few items except `list-us-offset20.json`
(full page). No credentials exist on this route.

- `list-{us,de,jp,pl}-offset20.json`: `/game/list?offset=20&limit=20`: USD, decimal-comma EUR,
  zero-decimal JPY, suffix-symbol PLN; games without an EA app price have `price: {}`.
- `game-battlefield-1-{us,de,jp}.json`: `/game/battlefield-1`: two EA app editions on sale
  plus add-ons (bundle packs, microcontent).
- `game-apex-legends-us.json`: free to play.
- `subscription-ea-play.json`, `subscription-ea-play-pro-offset100.json`:
  `/game/list/subscription` (EA Play 83 games, EA Play Pro 109, identical in US/DE/JP/BR).
