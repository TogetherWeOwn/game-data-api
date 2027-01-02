-- contract: PR #458 (primary-key history reader) is live in production (deploy 53344145070, commit f5c0c79e).
-- This index repeats the primary key of game_price_snapshot, so each public price change was stored in one more
-- b-tree. The history routes read the primary key since the release before this one.
-- Apply only when that release is live: an older Worker names the index with INDEXED BY and fails without it.
DROP INDEX game_price_snapshot_public_history;
