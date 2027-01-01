-- d1: planned index build
-- The old day/expiry index had no production range query. On upgrades from
-- the earlier PR revision, remove it without rebuilding it on fresh installs.
DROP INDEX IF EXISTS listing_dispatch_psn_reservation;

-- Only recoverable rows enter this index. The scheduler seeks the next expiry
-- or proof in timestamp order, then reads at most one recovery batch.
CREATE INDEX listing_dispatch_psn_recovery ON listing_dispatch((payload ->> '$.recoverAt'))
WHERE payload ->> '$.recoverAt' IS NOT NULL AND
  (name GLOB 'psn-unissued:*' OR (name GLOB 'psn-read:*' AND payload ->> '$.pendingStart' = 1));
