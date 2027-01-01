CREATE INDEX listing_dispatch_psn_reservation ON listing_dispatch(
  (payload ->> '$.reservationDay'),
  (payload ->> '$.claimUntil')
)
WHERE name GLOB 'psn-read:*' AND payload ->> '$.reservationDay' IS NOT NULL;
