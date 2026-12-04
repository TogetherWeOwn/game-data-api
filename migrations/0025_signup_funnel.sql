ALTER TABLE signup_tokens ADD COLUMN funnel_day TEXT;
ALTER TABLE accounts ADD COLUMN funnel_day TEXT;
ALTER TABLE accounts ADD COLUMN funnel_activated INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN funnel_paid INTEGER NOT NULL DEFAULT 0;

-- Anonymous daily attempt totals survive normal signup-token pruning.
CREATE TABLE signup_funnel_days (
  day TEXT PRIMARY KEY,
  signup_attempts INTEGER NOT NULL
) STRICT;

CREATE INDEX accounts_funnel_day ON accounts (funnel_day) WHERE funnel_day IS NOT NULL;

INSERT INTO schema_version (version) VALUES (25);
