-- Before 0073 a deleted currency transition left no trace. A cached low
-- witnesses its currency run only from low_since onward.
ALTER TABLE price_current ADD COLUMN low_replay_from INTEGER;
UPDATE price_current SET low_replay_from = low_since WHERE low_since > first_seen_at;
