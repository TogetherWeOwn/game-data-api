-- Store relationships attach to official product IDs. Catalog (re)mapping can move
-- a base product between games without rewriting the store's evidence.
CREATE TABLE product_relationships (
  store TEXT NOT NULL CHECK (store IN ('steam', 'xbox')),
  subject_namespace TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  subject_kind TEXT NOT NULL,
  relation TEXT NOT NULL,
  object_id TEXT NOT NULL,
  object_kind TEXT NOT NULL CHECK (object_kind IN ('base_game', 'dlc')),
  checked_on TEXT NOT NULL CHECK (date(checked_on, '+0 days') IS checked_on),
  PRIMARY KEY (store, subject_namespace, subject_id, relation, object_id),
  CHECK (
    (store = 'steam'
      AND subject_namespace = CASE subject_kind WHEN 'dlc' THEN 'app' ELSE 'bundle' END
      AND length(subject_id) BETWEEN 1 AND 10 AND subject_id GLOB '[1-9]*' AND subject_id NOT GLOB '*[^0-9]*'
      AND length(object_id) BETWEEN 1 AND 10 AND object_id GLOB '[1-9]*' AND object_id NOT GLOB '*[^0-9]*')
    OR (store = 'xbox' AND subject_namespace = 'product'
      AND length(subject_id) = 12 AND subject_id NOT GLOB '*[^0-9A-Z]*'
      AND length(object_id) = 12 AND object_id NOT GLOB '*[^0-9A-Z]*')
  ),
  CHECK ((store = 'steam' AND subject_namespace = 'bundle') OR subject_id <> object_id),
  CHECK (
    (relation = 'dlc_for' AND subject_kind = 'dlc' AND object_kind = 'base_game')
    OR (relation = 'edition_of' AND subject_kind = 'edition' AND object_kind = 'base_game')
    OR (relation = 'contains' AND subject_kind IN ('edition', 'bundle'))
  )
) STRICT, WITHOUT ROWID;

CREATE INDEX product_relationships_base ON product_relationships (store, object_id)
  WHERE object_kind = 'base_game';

-- Cyberpunk 2077, US storefronts, 2026-12-04. See docs/product-relationships.md for evidence.
WITH edges(store, subject_namespace, subject_id, subject_kind, relation, object_id, object_kind) AS (
  VALUES
    ('steam', 'app', '2138330', 'dlc', 'dlc_for', '1091500', 'base_game'),
    ('steam', 'bundle', '32470', 'edition', 'edition_of', '1091500', 'base_game'),
    ('steam', 'bundle', '32470', 'edition', 'contains', '1091500', 'base_game'),
    ('steam', 'bundle', '32470', 'edition', 'contains', '2138330', 'dlc'),
    ('xbox', 'product', '9NMJD11KCRL0', 'dlc', 'dlc_for', 'BX3M8L83BBRW', 'base_game'),
    ('xbox', 'product', '9P9G5WX8C0VH', 'edition', 'edition_of', 'BX3M8L83BBRW', 'base_game'),
    ('xbox', 'product', '9P9G5WX8C0VH', 'edition', 'contains', 'BX3M8L83BBRW', 'base_game'),
    ('xbox', 'product', '9P9G5WX8C0VH', 'edition', 'contains', '9NMJD11KCRL0', 'dlc'),
    ('xbox', 'product', '9PPKBQ18XR47', 'bundle', 'contains', 'BX3M8L83BBRW', 'base_game'),
    ('xbox', 'product', '9PPKBQ18XR47', 'bundle', 'contains', '9NMJD11KCRL0', 'dlc')
)
INSERT INTO product_relationships SELECT edges.*, '2026-12-04' FROM edges;

INSERT INTO schema_version (version) VALUES (35);
