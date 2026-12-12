# Look up a ranked game's trend

A customer compares the Free and Starter rankings and opens the leading game's rank to check its trend.

## Sub-features

- `ranking` checks the order of two Steam apps with equal peaks.
- `trend` checks the Starter detail for complete and sparse observations.
- `detail` follows a ranked game to its own record.

## How to get to it (user POV)

Use `GET /v1/ranks` on both plans. Follow the first game's ID to `GET /v1/games/12345678-1000-4000-8000-000000000001/rank` on Starter.

## Driving it with verify.mjs

Preconditions: Both keys work. The Global seed includes recent samples for apps `900001` and `900002`.

Run `env -i PATH="$PATH" "$verify" ranks`.

- **Free.** Expect app `900001` first and `900002` second. Neither entry includes `steam_trend`.
- **Starter.** Expect the same order. The first direction is `rising` and the second is null.
- **Game.** Expect the first entry's `steam_trend` under `data.ranking` and `data.global`.

## Gotchas

App `900002` lacks enough observed days for a direction and has no catalog ID. A missing `steam_trend` on Starter fails even when the direction is null.
