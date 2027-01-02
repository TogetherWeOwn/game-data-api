ALTER TABLE listing_dispatch ADD COLUMN claim_owner TEXT;

-- A rolled-back worker releases by timestamp alone. Owned releases clear both fields.
CREATE TRIGGER listing_dispatch_preserve_owner
BEFORE UPDATE OF sent_at ON listing_dispatch
WHEN NEW.sent_at IS NULL AND OLD.claim_owner IS NOT NULL AND NEW.claim_owner IS NOT NULL
BEGIN
  SELECT RAISE(IGNORE);
END;
