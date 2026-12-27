-- A listing request can lose the reply to a successful or a denied claim.
ALTER TABLE job_lease ADD COLUMN owner TEXT;
