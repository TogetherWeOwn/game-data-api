-- New-account links per client network per day (release-2 review of #69): the shared daily cap
-- can no longer be spent from one source. `ip_hash` is a keyed HMAC of the client's IPv4
-- address or IPv6 /64, `net_hash` of its IPv4 /24 or IPv6 /48 (not reversible without the
-- Worker's key); rows are pruned after 2 days.
-- `new_account` records at issue time whether the link was for an address with no account:
-- only those count toward the shared daily cap.
ALTER TABLE signup_tokens ADD COLUMN ip_hash TEXT CHECK (ip_hash IS NULL OR length(ip_hash) = 64);
ALTER TABLE signup_tokens ADD COLUMN net_hash TEXT CHECK (net_hash IS NULL OR length(net_hash) = 64);
ALTER TABLE signup_tokens ADD COLUMN new_account INTEGER NOT NULL DEFAULT 1 CHECK (new_account IN (0, 1));

CREATE INDEX signup_tokens_ip ON signup_tokens (ip_hash, created_at);
CREATE INDEX signup_tokens_net ON signup_tokens (net_hash, created_at);
CREATE INDEX signup_tokens_new ON signup_tokens (new_account, created_at);

INSERT INTO schema_version (version) VALUES (19);
