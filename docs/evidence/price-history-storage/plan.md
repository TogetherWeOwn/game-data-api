# #384 plan, written 2026-12-22T13:25:52Z, before any measurement

Base 7dc07bd8f237478bd493aa8f31e3583c868d85e3. One Boat machine of the default size.

## What counts as stored bytes

D1: game_price_snapshot, its two partial indexes, price_history_candidate, price_history_minimum, and for a candidate every
table and index it adds. Whole b-tree pages from dbstat, after replaying arrivals in order, not after VACUUM.
R2: every object under history/ (daily parts, both markers, daily confirmations, and for a candidate any dictionary),
body bytes plus key bytes.
Not counted, equal in every option: price_current, price_check, raw/ bodies.

## Claim to test

Candidate / base <= 0.10 in every seed at 365 days on the mixed world, for D1 plus R2 together AND for D1 alone.
D1 alone matters because D1 storage costs 50 times R2 storage and has the 10 GB limit.

## Decision rule

1. Bound first. source_ref holds a SHA-256 per read. Distinct hashes * 32 bytes is a floor for any encoding that keeps the
   source. If that floor is above 10% of the base, stop.
2. Exactness is a gate. One different row, order or type fails the option.
3. Bytes pass but a history page, lows, price windows, a price write or the daily archive costs more CPU, D1 rows, D1 trips or
   time than the base by more than the base-against-base control: report a miss because costs shift.
4. Report the misses. Do not tune the world to pass. Sensitivity: 90 and 730 days, bodies that differ on every read, each store alone.
   Seeds 1 to 5 for bytes and exactness. Timings: at least 5 alternating runs, cold and warm, with a base control.
