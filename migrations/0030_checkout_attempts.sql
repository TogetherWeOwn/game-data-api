-- Reserve one Stripe creation attempt per account before sending the request.
CREATE TABLE checkout_attempts (
  account_id TEXT PRIMARY KEY REFERENCES accounts (id),
  id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

INSERT INTO schema_version (version) VALUES (30);
