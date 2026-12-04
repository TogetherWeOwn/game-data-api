import { PROVIDERS } from "../catalog/model";
import { BLEND_SIZE, blendTop, snapshots } from "../global/blend";
import { storeName } from "../offers/stores";
import { ADAPTERS, DAY_MS } from "../prices/engine";
import { currencyExponent } from "../prices/money";

const PAGE = 1_000;
const PRICE_DROP_WINDOW = 7 * DAY_MS;
const STORE_PROVIDERS = PROVIDERS.filter((provider) => provider !== "igdb").sort();

interface PriceDropRow {
  game_id: string;
  product_id: string;
  region: string;
  slug: string | null;
  currency: string;
  previous_minor: number;
  final_minor: number;
  changed_at: number;
}

/** Export our own observed price drops. Steam storefront is the launch scope. */
export async function* priceRows(db: D1Database, now: number) {
  const store = "steam";
  const name = storeName(store);
  const adapter = ADAPTERS[store];
  const page = db.prepare(`
    SELECT ids.game_id, p.product_id, p.region, s.slug, p.currency,
           prev.final_minor AS previous_minor, p.final_minor, p.changed_at
    FROM price_current p
    CROSS JOIN game_external_ids ids ON ids.provider = p.store AND ids.external_id = p.product_id
    CROSS JOIN games g ON g.id = ids.game_id AND g.merged_into IS NULL
    CROSS JOIN game_price_snapshot prev ON prev.store = p.store AND prev.product_id = p.product_id
      AND prev.region = p.region AND prev.observed_at = (
        SELECT h.observed_at FROM game_price_snapshot h
        WHERE h.store = p.store AND h.product_id = p.product_id AND h.region = p.region AND h.observed_at < p.changed_at
        ORDER BY h.observed_at DESC LIMIT 1
      )
    LEFT JOIN store_product_slug s ON s.store = p.store AND s.product_id = p.product_id
    WHERE p.store = ?1 AND (p.product_id, p.region) > (?2, ?3) AND p.changed_at BETWEEN ?4 AND ?5
      AND p.status = 'priced' AND p.api_sellable = 1 AND p.source_route IN ('store_api', 'scrape')
      AND prev.status = 'priced' AND prev.api_sellable = 1 AND prev.source_route IN ('store_api', 'scrape')
      AND prev.currency = p.currency AND prev.final_minor > p.final_minor
    ORDER BY p.product_id, p.region LIMIT ?6
  `);
  let afterProduct = "";
  let afterRegion = "";
  for (;;) {
    const { results } = await page.bind(store, afterProduct, afterRegion, now - PRICE_DROP_WINDOW, now, PAGE)
      .all<PriceDropRow>();
    for (const row of results) {
      yield {
        game_id: row.game_id,
        store,
        store_name: name,
        store_product_id: row.product_id,
        store_url: adapter.productUrl(row.product_id, row.region, row.slug),
        region: row.region,
        currency: row.currency,
        exponent: currencyExponent(row.currency),
        previous_minor: row.previous_minor,
        final_minor: row.final_minor,
        drop_minor: row.previous_minor - row.final_minor,
        observed_at: new Date(row.changed_at).toISOString(),
      };
    }
    if (results.length < PAGE) break;
    ({ product_id: afterProduct, region: afterRegion } = results[results.length - 1]);
  }
}

export async function* mappingRows(db: D1Database) {
  const page = db.prepare(`
    SELECT ids.game_id, ids.provider AS store, ids.external_id AS store_product_id
    FROM game_external_ids ids
    CROSS JOIN games g ON g.id = ids.game_id AND g.merged_into IS NULL
    WHERE ids.provider = ?1 AND ids.external_id > ?2
    ORDER BY ids.external_id LIMIT ?3
  `);
  for (const store of STORE_PROVIDERS) {
    let after = "";
    for (;;) {
      const { results } = await page.bind(store, after, PAGE).all<{ game_id: string; store: string; store_product_id: string }>();
      yield* results;
      if (results.length < PAGE) break;
      after = results[results.length - 1].store_product_id;
    }
  }
}

export async function rankRows(db: D1Database, now: number) {
  const snapshot = await snapshots(db, now);
  if (!snapshot) return null;
  return {
    asOf: snapshot.at,
    rows: await blendTop(db, snapshot, BLEND_SIZE, 0),
  };
}
