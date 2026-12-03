-- Reseller title matching (src/stores/catalog-map.ts) looks up every game by its current name,
-- merged records included, then follows merged_into. games_name_search covers only unmerged rows.
CREATE INDEX games_search_name_all ON games(search_name);
