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
// Merge price_check.omitted_confirmed (retained on rotating US deals slices) alongside displaced
// batches in reseller_link_confirmed so both storage paths stay unified.
export const eshopChecks = `(
  SELECT store, region, check_key, last_success_at,
    CASE WHEN omitted_confirmed = '{}' THEN confirmed
      ELSE json_patch(omitted_confirmed, confirmed) END AS confirmed,
    api_sellable, source_route
  FROM price_check WHERE store = 'eshop'
  UNION ALL
  SELECT 'eshop', 'us', first_id, confirmed_at, products, 1, 'store_api'
  FROM reseller_link_confirmed WHERE provider = 'eshop:us'
)`;

// Full sweeps settle both titles and prices; deals sweeps confirm prices and block delayed
// full sweeps from attaching newer prices to older titles.
const fullPage = "checks.check_key GLOB 'eshop:all:us:*'";
const dealsPage = "checks.check_key GLOB 'eshop:deals:us:*'";
const usListingPage = `(${fullPage} OR ${dealsPage})`;
const usListingChecks = `FROM ${eshopChecks} AS checks
  WHERE checks.store = 'eshop' AND checks.region = 'us' AND ${usListingPage}`;

// An unchanged confirmation wins price ties just like a snapshot. When full sweeps are
// already guarded by planUsEshopConfirmations, only hot/deals pages need checking here.
export const newerUsEshopPriceSql = (fullPlanned: boolean) => `
  SELECT DISTINCT product.key AS id
  FROM ${eshopChecks} AS checks CROSS JOIN json_each(checks.confirmed) AS product
  WHERE checks.store = 'eshop' AND checks.region = 'us'
    AND ${fullPlanned ? dealsPage : usListingPage}
    AND checks.last_success_at >= ?4 AND ${validTime} AND product.value >= ?4`;

export interface UsEshopConfirmed {
  full: ReadonlySet<string>;
  deals: ReadonlySet<string>;
}

// The first observation wins ties, just as a snapshot does. Expand each qualifying map once,
// returning only IDs from this page, separated by full vs deals scope. A successful US page
// replaces its map only when last_success_at advances. Guard that read in the write batch so
// a racing full or deals confirmation triggers the same replan as a changed catalog link.
export async function planUsEshopConfirmations(
  db: D1Database,
  at: number,
  ids: string[],
  staleError: string,
  previouslyConfirmed?: UsEshopConfirmed,
) {
  const full = new Set(previouslyConfirmed?.full);
  const deals = new Set(previouslyConfirmed?.deals);
  if (ids.length === 0) return { full, deals, guard: null };

  const page = JSON.stringify(ids);
  const matches = `(
    SELECT json_group_array(DISTINCT product.key) FROM json_each(checks.confirmed) AS product
    WHERE ${validTime} AND product.value >= ?1
      AND product.key IN (SELECT value FROM json_each(?2))
  )`;
  // If one newer full map covers the whole page, tied maps cannot add any IDs.
  // Keep their versions so the batch does not expand them again.
  const { results } = await db
    .prepare(`
    WITH newer AS MATERIALIZED (
      SELECT check_key, last_success_at, ${fullPage} AS is_full, ${matches} AS products
      ${usListingChecks} AND checks.last_success_at > ?1
    )
    SELECT * FROM newer
    UNION ALL
    SELECT check_key, last_success_at, ${fullPage} AS is_full, CASE
      WHEN EXISTS (SELECT 1 FROM newer WHERE is_full AND json_array_length(products) = ?3) THEN '[]'
      ELSE ${matches} END
    ${usListingChecks} AND checks.last_success_at = ?1
  `)
    .bind(at, page, ids.length)
    .all<{ check_key: string; last_success_at: number; is_full: number; products: string }>();
  // A racing page can replace its map entirely. Keep every exclusion seen by
  // this sweep across its one retry, for both title resolution and snapshots.
  const versions = results.map(({ check_key, last_success_at, is_full, products }) => {
    const target = is_full ? full : deals;
    for (const id of JSON.parse(products) as string[]) target.add(id);
    return [check_key, last_success_at];
  });
  const guard = db
    .prepare(`
    SELECT json_extract('{}', ?4) FROM ${eshopChecks} AS checks
    CROSS JOIN json_each(checks.confirmed) AS product
    WHERE checks.store = 'eshop' AND checks.region = 'us' AND ${usListingPage} AND checks.last_success_at >= ?1
      AND (checks.check_key, checks.last_success_at) NOT IN (SELECT value->>0, value->>1 FROM json_each(?2))
      AND ${validTime} AND product.value >= ?1 AND product.key IN (SELECT value FROM json_each(?3))
  `)
    .bind(at, JSON.stringify(versions), page, staleError);
  return { full, deals, guard };
}
