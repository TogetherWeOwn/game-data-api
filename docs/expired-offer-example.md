# Find out why an offer became stale

An offer with `status: stale` has no price. The price response does not say why. Compare it with the latest recorded change to find the reason.

This page follows one sale across its end. You can reproduce every result offline, without an API key or a metered request.

The product IDs `409810001` and `409810002`, their prices and their dates are synthetic. They are test data in a local database, not real tracked products. Do not look them up in the hosted API.

## Reproduce the example offline

You need Node 24 and a checkout of this repository. `npm ci` downloads the dependencies. The test itself needs no network.

```sh
npm ci
npx vitest run test/expired-offer-example.test.ts
```

Expect `3 passed`. The test saves the synthetic offers and sets the clock to each time on this page. At each time, it sends these two requests to a local copy of the API:

- `GET /v1/prices/steam/{productId}?region=us` supplies `current`.
- `GET /v1/prices/steam/{productId}/history?region=us&limit=1` supplies `latestChange`.

The test fails if a result differs from the JSON on this page.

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

At `2026-12-03T18:00:00.000Z`, the same lookup returns no price. No store read has happened since, so both `checkedAt` and `latestChange` are the same as before. Only the time has passed `saleEndsAt`.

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

- The history request returns `200` with `changes: []`, so `latestChange` is null. The last change is older than your plan's price history. Free has 7 days, so a longer sale can end without a visible `saleEndsAt`.
- The history request returns `404`. The product has no public price history in that region.
- `latestChange.observedAt` is different from `current.changedAt`. The history does not include the change behind the current offer.

## Optional: look up your own product

You do not need this step to reproduce the example. It uses the hosted API, and each run makes two metered requests.

You need Bash, curl, jq and an API key. Choose a real product that the API tracks. Replace every value in angle brackets:

```sh
export API='<API origin>'
export GDA_API_KEY='<your key>'
export STORE='<store>' PRODUCT_ID='<store product ID>' REGION='<region>'
```

Then run the lookup:

```bash
lookup() {
  local url="$API/v1/prices/$1/$2" auth="Authorization: Bearer $GDA_API_KEY" current history
  current=$(curl -fsS -H "$auth" "$url?region=$3") || return
  history=$(curl -fsS -H "$auth" "$url/history?region=$3&limit=1") || return
  jq -n --argjson current "$current" --argjson history "$history" '{
    current: ($current.prices[0] | {status, price, changedAt, checkedAt}),
    latestChange: ($history.changes | map({observedAt, finalMinor: .price.finalMinor, saleEndsAt}) | .[0])
  }'
}
lookup "$STORE" "$PRODUCT_ID" "$REGION"
```

The function prints a result only when both requests succeed. If a request fails, it prints the curl error, such as `The requested URL returned error: 404`, and returns a nonzero status. A null `latestChange` therefore always means an empty history, not a failed request.

To compare results over time, repeat the last line. Your product's prices and dates differ from the example.
