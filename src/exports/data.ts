import { PROVIDERS } from "../catalog/model";
import { BLEND_SIZE, blendTop, snapshots } from "../global/blend";
import { storeName } from "../offers/stores";
import { ADAPTERS, DAY_MS } from "../prices/engine";
import { currencyExponent, validStoredAmountsSql } from "../prices/money";
import { MAX_MERGE_HOPS } from "../stores/catalog-map";

const PAGE = 1_000;
const RECENT_DROP_LIMIT = 4 * PAGE;
const PRICE_DROP_WINDOW = 7 * DAY_MS;
const STORE_PROVIDERS = PROVIDERS.filter((provider) => provider !== "igdb").sort();

interface PriceDropRow {
  game_id: string;
  product_id: string;
  region: string;
  currency: string;
  previous_minor: number;
  final_minor: number;
  changed_at: number;
}

const DIRECT_PRICE = `p.status = 'priced' AND p.api_sellable = 1
  AND p.source_route IN ('store_api', 'scrape') AND ${validStoredAmountsSql("p")}`;
const previousPrice = (amount: string) => `
  SELECT CASE WHEN h.status = 'priced' AND h.api_sellable = 1 AND h.currency = p.currency
    AND h.source_route IN ('store_api', 'scrape') AND h.final_minor > p.final_minor
    AND ${validStoredAmountsSql("h")}
    THEN ${amount} END
  FROM game_price_snapshot h
  WHERE h.store = p.store AND h.product_id = p.product_id AND h.region = p.region AND h.observed_at < p.changed_at
  ORDER BY h.observed_at DESC LIMIT 1`;

const RECENT_COLUMNS = `g.id AS game_id, p.product_id, p.region, p.currency,
  prev.atom AS previous_minor, p.final_minor, p.changed_at`;
const RECENT_JOINS = `
  CROSS JOIN json_each((${previousPrice("json_array(h.final_minor)")})) prev
  CROSS JOIN game_external_ids ids ON ids.provider = p.store AND ids.external_id = p.product_id
  CROSS JOIN games g ON g.id = ids.game_id AND g.merged_into IS NULL`;

const RECENT_DROPS = `
  WITH recent AS MATERIALIZED (
    SELECT ${RECENT_COLUMNS}
    FROM price_current p INDEXED BY price_current_deals_recent
    ${RECENT_JOINS}
    WHERE p.store = 'steam' AND p.changed_at BETWEEN ?1 AND ?2 AND p.discount_percent > 0
      AND (p.product_id, p.region) > ('', '') AND ${DIRECT_PRICE}
    UNION ALL
    SELECT ${RECENT_COLUMNS}
    FROM steam_export_regular_price_drops d
    CROSS JOIN price_current p ON p.store = 'steam' AND p.product_id = d.product_id
      AND p.region = d.region AND p.changed_at = d.changed_at
    ${RECENT_JOINS}
    WHERE d.changed_at BETWEEN ?1 AND ?2 AND p.discount_percent = 0
      AND (p.product_id, p.region) > ('', '') AND ${DIRECT_PRICE}
    LIMIT ?3
  )
  SELECT * FROM recent ORDER BY product_id, region`;

// OFFSET 0 prevents SQLite from flattening the subquery and seeking twice to get the previous
// price for an accepted row.
const DROP_PAGE = `
  SELECT g.id AS game_id, p.product_id, p.region, p.currency, p.previous_minor, p.final_minor, p.changed_at
  FROM (
    SELECT p.store, p.product_id, p.region, p.currency, p.final_minor, p.changed_at,
           (${previousPrice("h.final_minor")}) AS previous_minor
    FROM price_current p NOT INDEXED
    WHERE p.store = 'steam' AND (p.product_id, p.region) > (?1, ?2) AND p.changed_at BETWEEN ?3 AND ?4
      AND ${DIRECT_PRICE}
    ORDER BY p.product_id, p.region LIMIT ?5 OFFSET 0
  ) p
  LEFT JOIN game_external_ids ids ON p.previous_minor IS NOT NULL AND ids.provider = p.store AND ids.external_id = p.product_id
  LEFT JOIN games g ON g.id = ids.game_id AND g.merged_into IS NULL
  ORDER BY p.product_id, p.region`;

type PriceCandidate = Omit<PriceDropRow, "game_id" | "previous_minor"> & {
  game_id: string | null;
  previous_minor: number | null;
};

async function* priceDropRows(db: D1Database, now: number, usage: { d1_rows_read: number }) {
  const since = now - PRICE_DROP_WINDOW;
  const recent = await db
    .prepare(RECENT_DROPS)
    .bind(since, now, RECENT_DROP_LIMIT + 1)
    .all<PriceDropRow>();
  usage.d1_rows_read += recent.meta.rows_read;
  if (recent.results.length <= RECENT_DROP_LIMIT) {
    yield* recent.results;
    return;
  }

  const page = db.prepare(DROP_PAGE);
  let afterProduct = "";
  let afterRegion = "";
  for (;;) {
    const { results, meta } = await page
      .bind(afterProduct, afterRegion, since, now, PAGE)
      .all<PriceCandidate>();
    usage.d1_rows_read += meta.rows_read;
    for (const row of results) {
      const { game_id, previous_minor } = row;
      if (game_id !== null && previous_minor !== null) yield { ...row, game_id, previous_minor };
    }
    if (results.length < PAGE) break;
    ({ product_id: afterProduct, region: afterRegion } = results[results.length - 1]);
  }
}

export async function* priceRows(db: D1Database, now: number, usage: { d1_rows_read: number }) {
  const store = "steam";
  const name = storeName(store);
  const adapter = ADAPTERS[store];
  for await (const row of priceDropRows(db, now, usage)) {
    const exponent = currencyExponent(row.currency);
    if (exponent === null) continue;
    yield {
      game_id: row.game_id,
      store,
      store_name: name,
      store_product_id: row.product_id,
      store_url: adapter.productUrl(row.product_id, row.region, null),
      region: row.region,
      currency: row.currency,
      exponent,
      previous_minor: row.previous_minor,
      final_minor: row.final_minor,
      drop_minor: row.previous_minor - row.final_minor,
      observed_at: new Date(row.changed_at).toISOString(),
    };
  }
}

export async function* mappingRows(db: D1Database) {
  // UNION stops a cycle when it revisits a game. The seed counts toward the chain's row limit.
  const page = db.prepare(`
    SELECT CASE WHEN g.merged_into IS NULL THEN g.id ELSE (
      WITH RECURSIVE chain(id, merged_into) AS (
        SELECT g.id, g.merged_into
        UNION
        SELECT target.id, target.merged_into
        FROM chain CROSS JOIN games target ON target.id = chain.merged_into
        LIMIT ${MAX_MERGE_HOPS + 1}
      )
      SELECT id FROM chain WHERE merged_into IS NULL
    ) END AS game_id, ids.provider AS store, ids.external_id AS store_product_id
    FROM game_external_ids ids
    CROSS JOIN games g ON g.id = ids.game_id
    WHERE ids.provider = ?1 AND ids.external_id > ?2
    ORDER BY ids.external_id LIMIT ?3
  `);
  for (const store of STORE_PROVIDERS) {
    let after = "";
    for (;;) {
      const { results } = await page
        .bind(store, after, PAGE)
        .all<{ game_id: string | null; store: string; store_product_id: string }>();
      for (const { game_id, ...row } of results) {
        if (game_id !== null) yield { game_id, ...row };
      }
      // Advance by the last key read, even when its merge chain had no terminal.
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
