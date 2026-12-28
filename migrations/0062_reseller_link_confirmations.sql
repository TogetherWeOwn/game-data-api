-- One row for each batch of listing reads that agreed with links and reviews already stored
-- (src/catalog/listing-links.ts), so a delayed older read cannot undo them. `products` maps each
-- product ID to the time of the read, and `first_id` keeps apart batches read at the same time.
CREATE TABLE reseller_link_confirmed (
  provider TEXT NOT NULL,
  confirmed_at INTEGER NOT NULL,
  first_id TEXT NOT NULL,
  products TEXT NOT NULL CHECK (json_valid(products) AND json_type(products) = 'object'),
  PRIMARY KEY (provider, confirmed_at, first_id)
) STRICT, WITHOUT ROWID;
