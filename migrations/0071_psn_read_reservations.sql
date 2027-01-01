-- d1: planned index build
-- The build scans listing_dispatch but indexes only PSN reads with a reservation day.
-- Each reservation adds one index entry, removed when its lease is cleared.
CREATE INDEX listing_dispatch_psn_reservation ON listing_dispatch(
  (payload ->> '$.reservationDay'),
  (payload ->> '$.claimUntil')
)
WHERE name GLOB 'psn-read:*' AND payload ->> '$.reservationDay' IS NOT NULL;
