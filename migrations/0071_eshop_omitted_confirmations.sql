-- A US deals slice keeps the original confirmation times for omitted products so an
-- older full sweep cannot publish their prices or title links after the slice rotates.
ALTER TABLE price_check ADD COLUMN omitted_confirmed TEXT NOT NULL DEFAULT '{}'
  CHECK (json_valid(omitted_confirmed) AND json_type(omitted_confirmed) = 'object');
