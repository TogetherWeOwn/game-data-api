ALTER TABLE accounts ADD COLUMN quota_verified_email TEXT;

CREATE TABLE quota_upgrade_funnel (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  period TEXT NOT NULL,
  plan TEXT NOT NULL CHECK (plan IN ('free', 'starter')),
  threshold INTEGER NOT NULL CHECK (threshold IN (80, 100)),
  email_attempted INTEGER NOT NULL DEFAULT 0 CHECK (email_attempted IN (0, 1)),
  checkout_ref TEXT,
  checkout_at INTEGER,
  checkout_subscription_id TEXT,
  checkout_plan TEXT,
  paid INTEGER NOT NULL DEFAULT 0 CHECK (paid IN (0, 1)),
  PRIMARY KEY (account_id, period, plan, threshold)
) STRICT;

CREATE INDEX quota_upgrade_period ON quota_upgrade_funnel (period);
-- Apply the email cap across plan changes within a UTC month.
CREATE UNIQUE INDEX quota_upgrade_one_email ON quota_upgrade_funnel (account_id, period, threshold) WHERE email_attempted = 1;

INSERT INTO schema_version (version) VALUES (33);
