-- Signal-only listings (GMG): the store's index lags its product pages, so a listing row is a
-- change signal, never a price. Per product: the listing's last state (`signal_key`) and when it
-- was first seen (`signal_since`); when its product page was last read and validated it
-- (`read_at`, the read's ticket issue time); and page reads asked for since (`attempts`, the latest
-- at `attempted_at`), which make the product wait before it is asked for again. A page read at or
-- after `signal_since` validates the current signal: the index lags the page, so a page read after
-- the index changed shows at least that change. A newer page read that finds the product gone moves
-- `signal_since` past itself, withdrawing the earlier validation.
CREATE TABLE listing_signal (
  store TEXT NOT NULL,
  region TEXT NOT NULL,
  product_id TEXT NOT NULL,
  signal_key TEXT NOT NULL,
  signal_since INTEGER NOT NULL,
  read_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  attempted_at INTEGER,
  PRIMARY KEY (store, region, product_id)
) STRICT, WITHOUT ROWID;

INSERT INTO schema_version (version) VALUES (12);
