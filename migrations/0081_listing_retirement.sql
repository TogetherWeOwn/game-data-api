-- A legacy first-page success leaves listing_children untouched. Record which
-- success supplied the exact plan so a rollback can supersede it.
ALTER TABLE price_check ADD COLUMN listing_plan_at INTEGER;

-- Distinguish full vs hot sweeps sharing a first-page check_key at the same
-- sweepAt (such as PSN allDeals at UTC midnight) so full outranks hot.
ALTER TABLE price_check ADD COLUMN listing_sweep TEXT;

-- Older Workers check last_success_at in price_check before inserting a snapshot.
-- Keep it there. A retired child counts toward health again after another read
-- and a new plan. A late read alone cannot reopen a closed range.
ALTER TABLE price_check ADD COLUMN listing_retired_at INTEGER;
ALTER TABLE price_check ADD COLUMN listing_parent TEXT;

CREATE VIEW active_price_check AS
  SELECT child.* FROM price_check AS child
  WHERE CASE
    WHEN child.listing_retired_at IS NOT NULL THEN
      child.checked_at > child.listing_retired_at AND EXISTS (
        SELECT 1 FROM price_check AS parent
        WHERE parent.store = child.store AND parent.region = child.region
          AND parent.check_key = child.listing_parent
          AND (parent.listing_plan_at IS NOT parent.last_success_at
            OR instr(parent.listing_children, json_quote(child.check_key)) > 0)
      )
    WHEN child.store NOT IN ('gog', 'psn') THEN 1
    -- A rollback Worker can insert a child that had no check to retire.
    -- Look up its canonical first page by key, even when the plan never changes.
    ELSE NOT EXISTS (
      WITH parts AS (
        SELECT '[' || replace(json_quote(child.check_key), ':', '","') || ']' AS key_parts
      ), numbered(prefix, suffix, first, position) AS (
        SELECT 'gog:' || child.region || ':' || (key_parts ->> 2) || ':', '', 1, key_parts ->> 3
        FROM parts WHERE child.store = 'gog'
        UNION ALL
        SELECT 'psn:grid:' || upper(child.region) || ':' || (key_parts ->> 3) || ':',
          COALESCE(':' || (key_parts ->> 5) || ':' || (key_parts ->> 6), ''), 0, key_parts ->> 4
        FROM parts WHERE child.store = 'psn'
      )
      SELECT 1 FROM numbered JOIN price_check AS parent
        ON parent.store = child.store AND parent.region = child.region
        AND parent.check_key = numbered.prefix || numbered.first || numbered.suffix
      WHERE CAST(numbered.position AS INTEGER) > numbered.first
        AND child.check_key = numbered.prefix || CAST(numbered.position AS INTEGER) || numbered.suffix
        AND parent.listing_plan_at = parent.last_success_at AND parent.listing_last IS NOT NULL
        AND instr(parent.listing_children, json_quote(child.check_key)) = 0
    )
  END;
