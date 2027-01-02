-- Exact prices can overlap with unchanged signals from another listing page.
ALTER TABLE listing_signal ADD COLUMN last_listed_at INTEGER NOT NULL DEFAULT 0;
