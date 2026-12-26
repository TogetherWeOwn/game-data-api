# Compare regional prices

A customer checks the same Steam app in four markets and distinguishes a zero price from a missing amount.

## Sub-features

- `priced` preserves the currency and amount in minor units.
- `missing` distinguishes stale observations from unavailable products.

## How to get to it (user POV)

Call `GET /v1/prices/steam/409810001?region=gb` and change `region` to `us`, `jp`, and `de`.

## Driving it with verify.mjs

Preconditions: The Free key works. The fixture has Steam app `409810001` in all four requested markets.

Run `env -i PATH="$PATH" "$verify" prices`. Expect one row for the requested region in each 200 response.

- **Great Britain.** Expect `priced`, GBP, and `finalMinor` of 500.
- **United States.** Expect `priced`, USD, and `finalMinor` of zero.
- **Japan.** Expect `stale` with a null price.
- **Germany.** Expect `unavailable` with a null price.

## Gotchas

If a regional observation is missing, expect the check to fail with `404 not_tracked`. An unfiltered lookup can still return other markets. The fixture has no price history.

The setup writes these rows straight into D1, so this check passes even when a store parser accepts a malformed price. The US row has a list price of zero and is not a giveaway. Run [`offers`](offers.md) for both cases.
