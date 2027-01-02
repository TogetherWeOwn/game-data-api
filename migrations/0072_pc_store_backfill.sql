-- Earlier IGDB imports kept only the owner. A competing claim can be on
-- any page, so wait for a complete pass starting at cursor zero.
CREATE TABLE pc_store_backfill (
  cursor INTEGER PRIMARY KEY
) STRICT;

INSERT INTO pc_store_backfill (cursor)
SELECT 0 WHERE EXISTS (SELECT 1 FROM game_external_ids WHERE provider = 'igdb');
