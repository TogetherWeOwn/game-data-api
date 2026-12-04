import { PROVIDERS } from "../catalog/model";
import { BLEND_SIZE, blendTop, snapshots } from "../global/blend";
import { storeName } from "../offers/stores";
import { ADAPTERS, bucketCheckKey, bucketOf } from "../prices/engine";
import { currencyExponent } from "../prices/money";
import { staleAt } from "../prices/read";
import { parseConfirmed } from "../prices/refresh";

const PAGE = 1_000;
const CHECK_PAGE = 32;
const STORE_PROVIDERS = PROVIDERS.filter((provider) => provider !== "igdb").sort();

interface PriceRow {
  game_id: string;
  product_id: string;
  slug: string | null;
  currency: string;
  initial_minor: number;
  final_minor: number;
  discount_percent: number;
  changed_at: number;
  sale_ends_at: number | null;
}

export async function* priceRows(db: D1Database, now: number) {
  for (const adapter of Object.values(ADAPTERS)) {
    const store = adapter.store;
    const name = storeName(store);
    for (const { code: region } of adapter.regions) {
      // Read the first page before loading confirmations so unpopulated regions cost one lookup.
      const page = db.prepare(`
        SELECT ids.game_id, p.product_id, s.slug, p.currency, p.initial_minor, p.final_minor,
               p.discount_percent, p.changed_at, p.sale_ends_at
        FROM price_current p
        CROSS JOIN game_external_ids ids ON ids.provider = p.store AND ids.external_id = p.product_id
        CROSS JOIN games g ON g.id = ids.game_id AND g.merged_into IS NULL
        LEFT JOIN store_product_slug s ON s.store = p.store AND s.product_id = p.product_id
        WHERE p.store = ?1 AND p.product_id > ?2 AND p.region = ?3 AND p.status = 'priced'
          AND p.api_sellable = 1 AND p.source_route IN ('store_api', 'scrape')
        ORDER BY p.product_id LIMIT ?4
      `);
      let { results } = await page.bind(store, "", region, PAGE).all<PriceRow>();
      if (!results.length) continue;

      // Keep at most one region's confirmations. As in the listing API, a price change
      // itself confirms the amount, and an older read cannot override that timestamp.
      const confirmed = new Map<string, number>();
      const checks = db.prepare(`
        SELECT check_key, confirmed FROM price_check WHERE store = ?1 AND region = ?2 AND check_key > ?3
        ORDER BY check_key LIMIT ?4
      `);
      let after = "";
      for (;;) {
        const { results: entries } = await checks.bind(store, region, after, CHECK_PAGE)
          .all<{ check_key: string; confirmed: string }>();
        for (const { check_key, confirmed: raw } of entries) {
          const bucket = adapter.mode === "batch" && check_key.startsWith("bucket:");
          for (const [id, at] of Object.entries(parseConfirmed(raw))) {
            if (bucket && check_key !== bucketCheckKey(bucketOf(id))) continue;
            confirmed.set(id, Math.max(at, confirmed.get(id) ?? 0));
          }
        }
        if (entries.length < CHECK_PAGE) break;
        after = entries[entries.length - 1].check_key;
      }

      for (;;) {
        for (const row of results) {
          const checkedAt = Math.max(row.changed_at, confirmed.get(row.product_id) ?? 0);
          if (staleAt(adapter, row, checkedAt) <= now) continue;
          yield {
            game_id: row.game_id,
            store,
            store_name: name,
            store_product_id: row.product_id,
            store_url: adapter.productUrl(row.product_id, region, row.slug),
            region,
            currency: row.currency,
            exponent: currencyExponent(row.currency),
            initial_minor: row.initial_minor,
            final_minor: row.final_minor,
            discount_percent: row.discount_percent,
            changed_at: new Date(row.changed_at).toISOString(),
            checked_at: new Date(checkedAt).toISOString(),
            sale_ends_at: row.sale_ends_at === null ? null : new Date(row.sale_ends_at).toISOString(),
          };
        }
        if (results.length < PAGE) break;
        ({ results } = await page.bind(store, results[results.length - 1].product_id, region, PAGE).all<PriceRow>());
      }
    }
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
