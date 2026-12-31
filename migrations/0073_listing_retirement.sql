-- A legacy first-page success leaves listing_children untouched. Record which
-- success supplied the exact plan so a rollback can supersede it.
ALTER TABLE price_check ADD COLUMN listing_plan_at INTEGER;

-- Older Workers check last_success_at in price_check before inserting a snapshot.
-- Keep it there. A retired child counts toward health again after another read
-- and a new plan. A late read alone cannot reopen a closed range.
ALTER TABLE price_check ADD COLUMN listing_retired_at INTEGER;
ALTER TABLE price_check ADD COLUMN listing_parent TEXT;

CREATE VIEW active_price_check AS
  SELECT child.* FROM price_check AS child
  WHERE child.listing_retired_at IS NULL OR (
    child.checked_at > child.listing_retired_at AND EXISTS (
      SELECT 1 FROM price_check AS parent
      WHERE parent.store = child.store AND parent.region = child.region
        AND parent.check_key = child.listing_parent
        AND (parent.listing_plan_at IS NOT parent.last_success_at
          OR parent.listing_last IS NULL
          OR instr(parent.listing_children, json_quote(child.check_key)) > 0)
    )
  );
