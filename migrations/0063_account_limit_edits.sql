-- How many of an account's revisions were limit or status edits. Billing compares revision minus this count
-- (src/api.ts), so those edits no longer make a webhook read Stripe again.
ALTER TABLE accounts ADD COLUMN limit_edits INTEGER NOT NULL DEFAULT 0;
