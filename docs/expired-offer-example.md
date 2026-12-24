# Find out why an offer became stale

An offer with `status: stale` has no price. The price response does not say why. Compare it with the latest recorded change to find the reason.

The product, prices and dates on this page are synthetic.

## Look up the offer

You need Bash, curl, jq and an API key. Set `API` to the API origin and `GDA_API_KEY` to your key. Then define this function:

```bash
lookup() {
  local url="$API/v1/prices/$1/$2" auth="Authorization: Bearer $GDA_API_KEY"
  {
    curl -fsS -H "$auth" "$url?region=$3"
    curl -fsS -H "$auth" "$url/history?region=$3&limit=1"
  } | jq -s '{
    current: (.[0].prices[0] | {status, price, changedAt, checkedAt}),
    latestChange: (.[1].changes[0] | {observedAt, finalMinor: .price.finalMinor, saleEndsAt})
  }'
}
lookup steam 409810001 us
```

Each run makes two metered requests. Run the same command again at any time to repeat the lookup.

## Before the sale ends

At `2026-12-03T17:59:59.999Z`, the sale has one millisecond left. The offer has a price.

```json
{
  "current": {
    "status": "priced",
    "price": {
      "currency": "USD",
      "exponent": 2,
      "initialMinor": 3999,
      "finalMinor": 1999,
      "discountPercent": 50
    },
    "changedAt": "2026-12-01T12:00:00.000Z",
    "checkedAt": "2026-12-01T12:00:00.000Z"
  },
  "latestChange": {
    "observedAt": "2026-12-01T12:00:00.000Z",
    "finalMinor": 1999,
    "saleEndsAt": "2026-12-03T18:00:00.000Z"
  }
}
```

## When the sale ends

At `2026-12-03T18:00:00.000Z`, the same command returns no price. No store read has happened since, so both `checkedAt` and `latestChange` are the same as before. Only the time has passed `saleEndsAt`.

```json
{
  "current": {
    "status": "stale",
    "price": null,
    "changedAt": "2026-12-01T12:00:00.000Z",
    "checkedAt": "2026-12-01T12:00:00.000Z"
  },
  "latestChange": {
    "observedAt": "2026-12-01T12:00:00.000Z",
    "finalMinor": 1999,
    "saleEndsAt": "2026-12-03T18:00:00.000Z"
  }
}
```

`latestChange.finalMinor` is the ended sale price. Do not show it as the current price.

## After the next store read

At `2026-12-03T19:00:00.000Z`, a store read finds the regular price. The offer has a price again, and the latest change has no sale end.

```json
{
  "current": {
    "status": "priced",
    "price": {
      "currency": "USD",
      "exponent": 2,
      "initialMinor": 3999,
      "finalMinor": 3999,
      "discountPercent": 0
    },
    "changedAt": "2026-12-03T19:00:00.000Z",
    "checkedAt": "2026-12-03T19:00:00.000Z"
  },
  "latestChange": {
    "observedAt": "2026-12-03T19:00:00.000Z",
    "finalMinor": 3999,
    "saleEndsAt": null
  }
}
```

## A stale offer whose sale did not end

A price also becomes stale when no store read confirms it for more than 72 hours. This second product, `409810002`, has a discount without a published end. At `2026-12-04T12:00:00.001Z`, `current` is the same as for the ended sale. `saleEndsAt` is different.

```json
{
  "current": {
    "status": "stale",
    "price": null,
    "changedAt": "2026-12-01T12:00:00.000Z",
    "checkedAt": "2026-12-01T12:00:00.000Z"
  },
  "latestChange": {
    "observedAt": "2026-12-01T12:00:00.000Z",
    "finalMinor": 1999,
    "saleEndsAt": null
  }
}
```

## Read the reason

Use this table when `current.status` is `stale` and `latestChange.observedAt` equals `current.changedAt`.

| `latestChange.saleEndsAt` | `current.checkedAt`    | Reason                             |
| ------------------------- | ---------------------- | ---------------------------------- |
| Now or in the past        | 72 hours ago or less   | The sale ended.                    |
| Null or in the future     | More than 72 hours ago | No store read confirmed the price. |
| Now or in the past        | More than 72 hours ago | Both.                              |

You cannot tell the reason from these two responses in any other case:

- The values in `latestChange` are null. The last change is older than your plan's price history. Free has 7 days, so a longer sale can end without a visible `saleEndsAt`.
- The history request returns `404`. The product has no public price history.
- `latestChange.observedAt` is different from `current.changedAt`. The history does not include the change behind the current offer.

## Repeat this example offline

From a checkout with its dependencies installed, run:

```sh
npx vitest run test/expired-offer-example.test.ts
```

The test saves these offers in a local database and sets the clock to each time on this page. It sends the same two requests and compares the results with the JSON on this page. It does not contact a store or the hosted API.
