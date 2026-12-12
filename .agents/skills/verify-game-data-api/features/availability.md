# Check regional availability and quota

A customer checks whether Steam sells a game for Windows in the US and how that request affects monthly quota.

## Sub-features

- `access` distinguishes a plan restriction from an invalid key.
- `purchase` checks both the platform listing and purchase state.
- `quota` compares usage before and after each request.

## How to get to it (user POV)

Use `GET /v1/usage` and `GET /v1/games/b8a60000-1000-4000-8000-000000000001/availability?store=steam&market=us&platform=windows` with each plan.

## Driving it with verify.mjs

Preconditions: Both accounts have fresh quota. Steam app `409810001` has a US Windows listing and a fresh zero price.

Run `env -i PATH="$PATH" "$verify" availability`.

- **Free.** Expect 403 with `entitlement_required`. Read usage again. The sum of `quota.used` and `quota.reserved` stays at zero.
- **Starter.** Expect 200 and `observed` coverage. The app's status and purchase status both read `available`. The same quota sum goes from zero to one.

## Gotchas

The first request can reserve its unit before it appears as used. Later requests can reserve several units at once. Run this check first on fresh accounts.

If usage reports `api_key_revoked` while data requests work, check the seed expiry. Account checks compare timestamps as text. The local fixture formats the same expiry in ISO UTC.
