# Tell giveaways from malformed prices

A customer lists a store's prices and reads their alert log. A real giveaway costs zero and sends an alert. A malformed price changes nothing.

## Sub-features

- `giveaway` keeps a zero price that has a full discount.
- `malformed` rejects a zero price without a full discount, and a price with a misplaced comma.
- `alert` records one event for each real price drop.

## How to get to it (user POV)

Call `GET /v1/prices/gamersgate?region=us` and `GET /v1/prices/zapagames?region=us` on Free. Call `GET /v1/price-alerts/deliveries` on Starter.

## Driving it with verify.mjs

Preconditions: Both keys work. The setup opens both stores for collection and adds a verified Starter alert for any GamersGate drop of 1% or more.

Run `env -i PATH="$PATH" "$verify" offers`. The helper signs store pages and posts them to `/v1/ingest/:store`, as a collector does. It sends the [saved GamersGate page](../../../../test/fixtures/gamersgate/games_p1.json), then the same page with four edited offers. It also sends two synthetic ZapaGames products.

| Store      | Product    | Page sent                                  | Expected `finalMinor` | Expected alert |
| ---------- | ---------- | ------------------------------------------ | --------------------- | -------------- |
| GamersGate | `17089236` | $49.99 to $0.00, 100% off                  | 0                     | 4999 to 0      |
| GamersGate | `15188810` | $9.99 to $4.99, 50% off                    | 499                   | 999 to 499     |
| GamersGate | `24852700` | $19.99 to $0.00, 0% off                    | 1999                  | None           |
| GamersGate | `23872536` | $69.99 to $0.00, 99.99999999999999999% off | 6999                  | None           |
| ZapaGames  | `1`        | `$1,234.50`                                | 123450                | None           |
| ZapaGames  | `2`        | `$1234,567.00`                             | No row                | None           |

The other seven GamersGate offers keep their saved prices. The reply to the edited page shows two `changes` and two `rejected`.

If a value differs, the drive exits 1 and prints every difference. Lines that start with `+` show what the API returned.

## Regression control

Revision `3d58982b` accepts all three malformed prices. After a change to this check, run it there to confirm that it still fails.

```sh
git worktree add --detach ../offers-control 3d58982b
cp -r .agents/skills/verify-game-data-api ../offers-control/.agents/skills/
(cd ../offers-control && npm ci && env -i PATH="$PATH" "$verify" offers)
git worktree remove --force ../offers-control
```

Expect exit 1. The `+` lines show zero for `24852700` and `23872536`, an alert for each, and 123456700 for ZapaGames product `2`.

## Gotchas

The API caches a store's price list. Read it once, after the last page.

The API refuses a whole page when it rejects more than 20% of the offers. The edited page has 11 offers, so a third rejection removes both expected alerts and keeps every saved price.

The alert goes to `alerts.invalid`, so each delivery stays `pending` with `destination_not_public`. This check covers the recorded event. It does not cover webhook delivery.

GamersGate and ZapaGames stand in for every store here. A pass does not cover another store's parser.
