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

The other seven GamersGate offers keep their saved prices.

The helper compares all five page replies. The ZapaGames list schedules two product pages without writing prices. Each product must have its own reply.

| Page sent              | `result`    | `changes` | `rejected` |
| ---------------------- | ----------- | --------- | ---------- |
| Saved GamersGate page  | `written`   | 11        | 0          |
| Edited GamersGate page | `written`   | 2         | 2          |
| ZapaGames list         | `unchanged` | 0         | 0          |
| ZapaGames product `1`  | `written`   | 1         | 0          |
| ZapaGames product `2`  | `unchanged` | 0         | 1          |

If a value differs, the drive exits 1 and prints every difference. Lines that start with `+` show what the API returned.

## Regression control

Revision `3d58982b` accepts all three malformed prices. After a change to this check, run this Bash block to confirm that the check still fails there.

```bash
(
  set -euo pipefail
  mkdir -p .logs
  proof=$(mktemp -d "$PWD/.logs/offers-control-XXXXXX")
  control=$(mktemp -d "$PWD/../offers-control-XXXXXX")
  trap 'echo "Not confirmed. Kept proof $proof and checkout $control"' EXIT
  git worktree add --detach "$control" 3d58982b
  cp -r .agents/skills/verify-game-data-api "$control/.agents/skills/"
  ln -s "$proof" "$control/.logs"
  (cd "$control" && npm ci) 2>&1 | tee "$proof/install.txt"
  (cd "$control" && env -i PATH="$PATH" "$verify" offers) 2>&1 | tee "$proof/offers.txt" ||
    echo "Exit: $?" | tee -a "$proof/offers.txt"
  diff - <(grep '^[+-]  ' "$proof/offers.txt") <<'EOF'
+     [
+       '23872536',
+       6999,
+       0
+     ],
+     [
+       '24852700',
+       1999,
+       0
+     ]
+     '23872536': 0,
+     '24852700': 0,
-     '23872536': 6999,
-     '24852700': 1999,
+       'written',
+       1,
-       'unchanged',
-       1
+       4,
+       0
-       2,
-       2
+     '2': 123456700
EOF
  git worktree remove --force "$control"
  trap - EXIT
  ls "$proof"/verify-game-data-api-*/requests.jsonl
  echo "Confirmed the expected failure. Proof: $proof"
)
```

Expect `Exit: 1`, then `Confirmed the expected failure`. A setup failure also exits 1, so the block compares the differences. They show an alert and a stored zero for `23872536` and `24852700`, 123456700 for ZapaGames product `2`, and replies that reject nothing.

Cleanup removes only the temporary checkout. The printed proof folder stays in `.logs`. It holds the raw responses in `verify-game-data-api-*/requests.jsonl`, the output and exit code in `offers.txt`, and the install log in `install.txt`.

`Not confirmed` means that setup failed, the run stopped, or the differences changed. The block then keeps the checkout too. Read `install.txt` and `offers.txt` first. When you no longer need the checkout, run `git worktree remove --force` with its printed path.

## Gotchas

The API caches a store's price list. Read it once, after the last page.

The edited page has 11 offers. The two unconfirmed zeros count as rejected, but the API applies its 80% parse requirement to the other nine. If one more offer fails to parse, the API still writes the two price drops. If two more fail, it blocks the page with four rejections, keeps the saved prices and records no alerts.

The check can read a recorded event before the first delivery attempt. A pending delivery to `alerts.invalid` can have zero attempts and no error yet. After an attempt, it can show `destination_not_public`. The check does not verify webhook delivery.

GamersGate and ZapaGames stand in for every store here. A pass does not cover another store's parser.
