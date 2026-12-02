-- Accounts, API keys and Stripe webhook idempotency (GDA-ACCOUNTS).
-- Keys are stored only as SHA-256 of the full key. Limits come from the plan in code
-- unless an override is set for a custom contract.

CREATE TABLE accounts (
  id TEXT PRIMARY KEY CHECK (id GLOB 'acct_*'),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  email TEXT CHECK (email IS NULL OR length(email) <= 320),
  plan TEXT NOT NULL CHECK (plan IN ('free', 'starter', 'pro', 'business', 'internal')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  rpm_override INTEGER CHECK (rpm_override IS NULL OR rpm_override > 0),
  quota_override INTEGER CHECK (quota_override IS NULL OR quota_override > 0),
  stripe_customer_id TEXT UNIQUE,
  stripe_subscription_id TEXT UNIQUE,
  -- Bumped on every plan, status or limit change; the limiter ignores older revisions.
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  -- `created` (Unix seconds) of the last Stripe event applied; older events are ignored.
  billing_event_at INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY CHECK (length(id) = 16),
  account_id TEXT NOT NULL REFERENCES accounts (id),
  name TEXT CHECK (name IS NULL OR length(name) <= 100),
  key_hash TEXT NOT NULL UNIQUE CHECK (length(key_hash) = 64),
  last4 TEXT NOT NULL CHECK (length(last4) = 4),
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  created_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT,
  rotated_to TEXT REFERENCES api_keys (id)
) STRICT;

CREATE INDEX api_keys_account ON api_keys (account_id, status);

CREATE INDEX api_keys_rotated_to ON api_keys (rotated_to);

-- Checkout sessions this deployment created; completion events must match one.
CREATE TABLE checkout_sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts (id),
  plan TEXT NOT NULL CHECK (plan IN ('starter', 'pro', 'business')),
  price_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT
) STRICT;

CREATE TABLE billing_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  received_at TEXT NOT NULL
) STRICT;

INSERT INTO schema_version (version) VALUES (2);
