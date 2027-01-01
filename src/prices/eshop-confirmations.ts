import { STALE_AFTER_MS } from "./engine";

// Match parseConfirmed. SQLite compares text (including JSON objects) above any number.
const validTime = `product.type IN ('integer', 'real') AND product.value <= ${Number.MAX_SAFE_INTEGER}
    AND product.value = CAST(product.value AS INTEGER)`;

// Keep displaced products in the same batch format as unchanged link confirmations.
// The provider keeps these rows separate from link expiry. The original page key
// distinguishes deals from full observations and, with the success time, identifies
// the version seen by the planner. Identical bodies cannot drop any product IDs.
export function retainUsEshopConfirmations(
  db: D1Database,
  checkKey: string,
  at: number,
  bodyHash: string,
  products: readonly string[],
) {
  const cutoff = at - STALE_AFTER_MS;
  return [
    db
      .prepare(`
      INSERT INTO reseller_link_confirmed (provider, confirmed_at, first_id, products)
      SELECT 'eshop:us', checks.last_success_at, checks.check_key, json_group_object(product.key, product.value)
      FROM price_check AS checks CROSS JOIN json_each(checks.confirmed) AS product
      WHERE checks.store = 'eshop' AND checks.region = 'us' AND checks.check_key = ?1
        AND checks.last_success_at < ?2 AND checks.last_success_at >= ?3 AND checks.body_hash IS NOT ?4
        AND ${validTime} AND product.value >= ?3
        AND product.key NOT IN (SELECT value FROM json_each(?5))
      HAVING count(*) > 0
    `)
      .bind(checkKey, at, cutoff, bodyHash, JSON.stringify(products)),
    db
      .prepare(
        "DELETE FROM reseller_link_confirmed WHERE provider = 'eshop:us' AND confirmed_at < ?",
      )
      .bind(cutoff),
  ];
}

// Read the original timestamps on price routes too, without counting old pages as check units.
export const eshopChecks = `(
  SELECT store, region, check_key, last_success_at, confirmed FROM price_check WHERE store = 'eshop'
  UNION ALL
  SELECT 'eshop', 'us', first_id, confirmed_at, products
  FROM reseller_link_confirmed WHERE provider = 'eshop:us'
)`;

// A hot sweep confirms prices only, while a full sweep also settles unmatched titles.
const fullPage = "checks.check_key GLOB 'eshop:all:us:*'";
const fullChecks = `FROM ${eshopChecks} AS checks
  WHERE checks.store = 'eshop' AND checks.region = 'us' AND ${fullPage}`;

// An unchanged confirmation wins price ties just like a snapshot. Always check hot
// pages in the price transaction. Without a title plan, also check full pages,
// including dynamically split slices.
export const newerUsEshopPriceSql = (fullPlanned: boolean) => `
  SELECT product.key FROM ${eshopChecks} AS checks CROSS JOIN json_each(checks.confirmed) AS product
  WHERE checks.store = 'eshop' AND checks.region = 'us'
    ${fullPlanned ? `AND NOT (${fullPage})` : ""}
    AND checks.last_success_at >= ?4 AND ${validTime} AND product.value >= ?4`;

// The first full observation wins ties, just as a snapshot does. Expand each
// qualifying map once, returning only IDs from this page. A successful US page
// replaces its map only when last_success_at advances. Guard that read in the write
// batch so a racing confirmation triggers the same replan as a changed catalog link.
export async function planUsEshopConfirmations(
  db: D1Database,
  at: number,
  ids: string[],
  staleError: string,
  previouslyConfirmed?: ReadonlySet<string>,
) {
  const confirmed = new Set(previouslyConfirmed);
  if (ids.length === 0) return { confirmed, guard: null };

  const page = JSON.stringify(ids);
  const matches = `(
    SELECT json_group_array(DISTINCT product.key) FROM json_each(checks.confirmed) AS product
    WHERE ${validTime} AND product.value >= ?1
      AND product.key IN (SELECT value FROM json_each(?2))
  )`;
  // If one newer map covers the whole page, tied maps cannot add any IDs.
  // Keep their versions so the batch does not expand them again.
  const { results } = await db
    .prepare(`
    WITH newer AS MATERIALIZED (
      SELECT check_key, last_success_at, ${matches} AS products
      ${fullChecks} AND checks.last_success_at > ?1
    )
    SELECT * FROM newer
    UNION ALL
    SELECT check_key, last_success_at, CASE
      WHEN EXISTS (SELECT 1 FROM newer WHERE json_array_length(products) = ?3) THEN '[]'
      ELSE ${matches} END
    ${fullChecks} AND checks.last_success_at = ?1
  `)
    .bind(at, page, ids.length)
    .all<{ check_key: string; last_success_at: number; products: string }>();
  // A racing page can replace its map entirely. Keep every exclusion seen by
  // this sweep across its one retry, for both title resolution and snapshots.
  const versions = results.map(({ check_key, last_success_at, products }) => {
    for (const id of JSON.parse(products) as string[]) confirmed.add(id);
    return [check_key, last_success_at];
  });
  const guard = db
    .prepare(`
    SELECT json_extract('{}', ?4) FROM ${eshopChecks} AS checks
    CROSS JOIN json_each(checks.confirmed) AS product
    WHERE checks.region = 'us' AND ${fullPage} AND checks.last_success_at >= ?1
      AND (checks.check_key, checks.last_success_at) NOT IN (SELECT value->>0, value->>1 FROM json_each(?2))
      AND ${validTime} AND product.value >= ?1 AND product.key IN (SELECT value FROM json_each(?3))
  `)
    .bind(at, JSON.stringify(versions), page, staleError);
  return { confirmed, guard };
}
