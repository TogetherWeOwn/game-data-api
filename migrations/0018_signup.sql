-- Self-serve signup (GDA-PORTAL): single-use email links, stored only as SHA-256.
-- Rows are tiny and also serve as the per-email and daily send counters.

CREATE TABLE signup_tokens (
  token_hash TEXT PRIMARY KEY CHECK (length(token_hash) = 64),
  email TEXT NOT NULL CHECK (length(email) BETWEEN 3 AND 254),
  -- Paid plan the visitor picked on /pricing; the dashboard offers its Checkout.
  plan TEXT CHECK (plan IS NULL OR plan IN ('starter', 'pro', 'business')),
  -- `response` links (test-key environments) may only create new accounts.
  delivery TEXT NOT NULL CHECK (delivery IN ('email', 'response')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  -- Random id of the redemption that spent the link; its key writes commit with it.
  redemption TEXT,
  -- SHA-256 of the browser cookie of whoever asked for the link: only that browser can
  -- spend it, so a forwarded link can't sign someone else in.
  browser_hash TEXT NOT NULL CHECK (length(browser_hash) = 64)
) STRICT;

-- Per-address caps count case variants together (most mailboxes ignore case).
CREATE INDEX signup_tokens_email ON signup_tokens (lower(email), created_at);

CREATE INDEX signup_tokens_created ON signup_tokens (created_at);

-- Sign-in by email looks accounts up case-insensitively.
CREATE INDEX accounts_email_lower ON accounts (lower(email));

-- One open Checkout per account: its URL and Stripe expiry (Unix seconds).
ALTER TABLE checkout_sessions ADD COLUMN url TEXT;
ALTER TABLE checkout_sessions ADD COLUMN expires_at INTEGER;
-- Return URLs of the session: an open one is handed back only to the same request.
ALTER TABLE checkout_sessions ADD COLUMN success_url TEXT;
ALTER TABLE checkout_sessions ADD COLUMN cancel_url TEXT;

CREATE INDEX checkout_sessions_open ON checkout_sessions (account_id, completed_at, expires_at);

INSERT INTO schema_version (version) VALUES (18);
