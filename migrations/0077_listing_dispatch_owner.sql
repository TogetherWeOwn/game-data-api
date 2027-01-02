ALTER TABLE listing_dispatch ADD COLUMN claim_owner TEXT;

-- A rolled-back worker releases by timestamp alone. Owned releases clear both fields.
CREATE TRIGGER listing_dispatch_preserve_owner
BEFORE UPDATE OF sent_at ON listing_dispatch
WHEN NEW.sent_at IS NULL AND OLD.claim_owner IS NOT NULL AND NEW.claim_owner IS NOT NULL
  AND NEW.name IS OLD.name AND NEW.payload IS OLD.payload AND NEW.created_at IS OLD.created_at
  AND NEW.sweep IS OLD.sweep AND NEW.planned IS OLD.planned
BEGIN
  SELECT RAISE(IGNORE);
END;

-- Legacy Discover replacements pass the guard above but inherit the old claim.
CREATE TRIGGER listing_dispatch_release_replacement
AFTER UPDATE OF sent_at ON listing_dispatch
WHEN NEW.sent_at IS NULL AND NEW.claim_owner IS NOT NULL
BEGIN
  UPDATE listing_dispatch SET claim_owner = NULL WHERE name = NEW.name;
END;
