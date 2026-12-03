-- Signup links per client IP per day (#69 release review): the shared daily cap can no longer
-- be spent from one source. SHA-256 of CF-Connecting-IP; rows are pruned after 2 days.
ALTER TABLE signup_tokens ADD COLUMN ip_hash TEXT CHECK (ip_hash IS NULL OR length(ip_hash) = 64);

CREATE INDEX signup_tokens_ip ON signup_tokens (ip_hash, created_at);

INSERT INTO schema_version (version) VALUES (19);
