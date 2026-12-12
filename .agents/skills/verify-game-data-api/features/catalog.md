# Match a game across stores

A customer starts with a Steam app, finds its Xbox product, and checks that both lead to the same catalog game.

## Sub-features

- `external` resolves two store IDs to the canonical game.
- `game` retrieves that game directly.

## How to get to it (user POV)

Look up a product at `GET /v1/games/external/steam/409810001` or `GET /v1/games/external/xbox/ABC123456789`. Follow the returned ID to `GET /v1/games/b8a60000-1000-4000-8000-000000000001`.

## Driving it with verify.mjs

Preconditions: The Free key works. The catalog fixture includes both products and the merged game.

Run `env -i PATH="$PATH" "$verify" catalog`.

- **Steam.** Expect `data.id` to be `b8a60000-1000-4000-8000-000000000001` and `data.external_ids.xbox` to contain `ABC123456789`.
- **Xbox.** Look up the returned product. Its game ID must match Steam's.
- **Catalog.** Read the game by ID. Expect the same game and store mappings.

## Gotchas

Steam points to an older game that merged into the current one. Returning the old ID ending in `0003` fails the lookup.
