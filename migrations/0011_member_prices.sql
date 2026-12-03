-- PRICE-PSN: members-only prices (PS Plus). All three NULL when the store shows no member price.
-- The member price is part of state_key, so a member-price change is a price change.
-- Column CHECKs only (SQLite cannot add table constraints in place); each may name columns added
-- before it, so the last two also hold the "all three or none" rule.
ALTER TABLE price_current ADD COLUMN member_program TEXT
  CHECK (member_program IS NULL OR (length(member_program) BETWEEN 1 AND 32));
ALTER TABLE price_current ADD COLUMN member_price_minor INTEGER
  CHECK ((member_price_minor IS NULL) = (member_program IS NULL)
    AND (member_price_minor IS NULL OR member_price_minor BETWEEN 0 AND 10000000000));
ALTER TABLE price_current ADD COLUMN member_price_ends_at INTEGER
  CHECK (member_price_ends_at IS NULL OR (member_program IS NOT NULL AND member_price_ends_at > 0));
ALTER TABLE game_price_snapshot ADD COLUMN member_program TEXT
  CHECK (member_program IS NULL OR (length(member_program) BETWEEN 1 AND 32));
ALTER TABLE game_price_snapshot ADD COLUMN member_price_minor INTEGER
  CHECK ((member_price_minor IS NULL) = (member_program IS NULL)
    AND (member_price_minor IS NULL OR member_price_minor BETWEEN 0 AND 10000000000));
ALTER TABLE game_price_snapshot ADD COLUMN member_price_ends_at INTEGER
  CHECK (member_price_ends_at IS NULL OR (member_program IS NOT NULL AND member_price_ends_at > 0));

INSERT INTO schema_version (version) VALUES (11);
