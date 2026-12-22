-- An hour's 1,000 entries sit next to each other in this order. With the subject first, each hourly
-- snapshot changed about 1,000 pages all over the index.
DROP INDEX global_blend_subject;
CREATE UNIQUE INDEX global_blend_subject ON global_blend(at, subject);
