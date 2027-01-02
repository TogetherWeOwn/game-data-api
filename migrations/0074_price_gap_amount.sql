CREATE INDEX price_gap_amount ON price_history_gap
  (store, product_id, region, currency, final_minor);
