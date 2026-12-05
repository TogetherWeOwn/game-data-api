ALTER TABLE signup_tokens ADD COLUMN funnel_source TEXT CHECK (funnel_source = 'steam-winter-sale-2026');
ALTER TABLE accounts ADD COLUMN funnel_source TEXT CHECK (funnel_source = 'steam-winter-sale-2026');
ALTER TABLE signup_funnel_days ADD COLUMN winter_sale_attempts INTEGER NOT NULL DEFAULT 0;

INSERT INTO schema_version (version) VALUES (44);
