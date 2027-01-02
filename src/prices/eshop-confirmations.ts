import { STALE_AFTER_MS } from "./engine";

// Match parseConfirmed. SQLite compares text (including JSON objects) above any number.
const validTime = `product.type IN ('integer', 'real') AND product.value <= ${Number.MAX_SAFE_INTEGER}
    AND product.value = CAST(product.value AS INTEGER)`;

// Match CAN_ORDER in refresh.ts: private or affiliate checks never confirm or order public US prices.
const canOrder = "checks.api_sellable IS NOT 0 AND checks.source_route IS NOT 'affiliate_feed'";

const objectOrEmpty = (expr: string) =>
  `CASE WHEN json_type(${expr}) = 'object' THEN ${expr} ELSE '{}' END`;

// Keep displaced products in the same batch format as unchanged link confirmations.
// The provider keeps these rows separate from link expiry. The original page key
// distinguishes deals from full observations and, with the success time, identifies
// the version seen by the planner. Identical bodies cannot drop any product IDs from
// confirmed, though pre-deploy omitted_confirmed or undrained olderReadSql maps may
// still hold displaced entries that must be drained before aging out.
export function retainUsEshopConfirmations(
  db: D1Database,
  checkKey: string,
  at: number,
  bodyHash: string,
  confirmedIds: readonly string[],
  unconfirmedIds: readonly string[] = [],
) {
  const cutoff = at - STALE_AFTER_MS;
  return [
    db
      .prepare(`
      WITH target AS MATERIALIZED (
        SELECT check_key, last_success_at, body_hash, confirmed, omitted_confirmed,
          CASE WHEN source_read_at = last_success_at
            AND json_type(previous_read, '$.confirmed') = 'object'
            THEN previous_read ->> '$.confirmed' END AS previous_confirmed
        FROM price_check AS checks
        WHERE checks.store = 'eshop' AND checks.region = 'us' AND checks.check_key = ?1
          AND checks.last_success_at < ?2 AND checks.last_success_at >= ?3
          AND (checks.body_hash IS NOT ?4
            OR checks.omitted_confirmed != '{}'
            OR (checks.source_read_at = checks.last_success_at
              AND json_type(checks.previous_read, '$.confirmed') = 'object'
              AND COALESCE(CAST(checks.previous_read ->> 'olderReads' AS INTEGER), 0) > 0
              AND COALESCE(CAST(checks.previous_read ->> 'olderDrained' AS INTEGER), 0) = 0))
          AND ${canOrder}
      ), displaced AS (
        SELECT product.key, MAX(CAST(product.value AS INTEGER)) AS at
        FROM (
          SELECT key, type, value FROM target CROSS JOIN json_each(
            CASE WHEN target.body_hash IS NOT ?4 AND json_type(target.confirmed) = 'object'
              THEN target.confirmed ELSE '{}' END
          )
          UNION ALL
          SELECT key, type, value FROM target CROSS JOIN json_each(
            CASE WHEN target.omitted_confirmed != '{}' AND json_type(target.omitted_confirmed) = 'object'
              THEN target.omitted_confirmed ELSE '{}' END
          )
          UNION ALL
          SELECT key, type, value FROM target CROSS JOIN json_each(
            ${objectOrEmpty("target.previous_confirmed")}
          )
        ) AS product
        WHERE ${validTime} AND product.value >= ?3
          AND product.key NOT IN (SELECT value FROM json_each(?5))
        GROUP BY product.key
      )
      INSERT INTO reseller_link_confirmed (provider, confirmed_at, first_id, products)
      SELECT 'eshop:us', target.last_success_at, target.check_key, json_group_object(displaced.key, displaced.at)
      FROM target CROSS JOIN displaced
      WHERE NOT (
        displaced.key IN (SELECT value FROM json_each(?6))
        AND COALESCE(
          json_type(${objectOrEmpty("target.confirmed")}, '$."' || displaced.key || '"') IN ('integer', 'real')
            AND json_extract(${objectOrEmpty("target.confirmed")}, '$."' || displaced.key || '"') >= displaced.at,
          0
        )
      )
        AND NOT EXISTS (
          SELECT 1 FROM reseller_link_confirmed AS kept
          WHERE kept.provider = 'eshop:us' AND kept.first_id = target.check_key
            AND kept.confirmed_at >= displaced.at
            AND json_type(kept.products, '$."' || displaced.key || '"') IN ('integer', 'real')
            AND json_extract(kept.products, '$."' || displaced.key || '"') >= displaced.at
        )
      HAVING count(*) > 0
      ON CONFLICT (provider, confirmed_at, first_id) DO UPDATE SET
        products = json_patch(products, excluded.products)
      WHERE reseller_link_confirmed.products IS NOT excluded.products
    `)
      .bind(
        checkKey,
        at,
        cutoff,
        bodyHash,
        JSON.stringify(confirmedIds),
        JSON.stringify(unconfirmedIds),
      ),
    db
      .prepare(
        "DELETE FROM reseller_link_confirmed WHERE provider = 'eshop:us' AND confirmed_at < ?",
      )
      .bind(cutoff),
  ];
}

// Keep displaced products confirmed by an older US read that olderReadSql placed
// into previous_read.confirmed so a later forward advance cannot age them out before STALE_AFTER_MS.
export function retainOlderUsEshopConfirmations(
  db: D1Database,
  checkKey: string,
  at: number,
  confirmedIds: readonly string[],
) {
  return [
    db
      .prepare(`
      INSERT INTO reseller_link_confirmed (provider, confirmed_at, first_id, products)
      SELECT 'eshop:us', ?2, checks.check_key, json_group_object(product.value, ?2)
      FROM price_check AS checks
      CROSS JOIN (SELECT DISTINCT value FROM json_each(?3)) AS product
      WHERE changes() > 0
        AND checks.store = 'eshop' AND checks.region = 'us' AND checks.check_key = ?1
        AND checks.last_success_at > ?2 AND ?2 >= checks.last_success_at - ${STALE_AFTER_MS}
        AND ${canOrder}
        AND json_extract(${objectOrEmpty("checks.confirmed")}, '$."' || product.value || '"') IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM reseller_link_confirmed AS kept
          WHERE kept.provider = 'eshop:us' AND kept.first_id = checks.check_key
            AND kept.confirmed_at >= ?2
            AND json_extract(kept.products, '$."' || product.value || '"') >= ?2
        )
      HAVING count(*) > 0
      ON CONFLICT (provider, confirmed_at, first_id) DO UPDATE SET
        products = json_patch(products, excluded.products)
      WHERE reseller_link_confirmed.products IS NOT excluded.products
    `)
      .bind(checkKey, at, JSON.stringify(confirmedIds)),
  ];
}

// Read the original timestamps on price routes too, without counting old pages as check units
// and without expanding JSON maps with json_each on read paths. Each emitted row holds a
// JSON object {productId: timestamp} so read.ts scalar lookups and US listing guards take the
// maximum timestamp across confirmed, omitted_confirmed (legacy/#591 deals slices),
// reseller_link_confirmed, and undrained pre-deploy olderReadSql traces in a single price_check scan.
export const eshopChecks = `(
  SELECT store, region, check_key, last_success_at,
    COALESCE(CAST(previous_read ->> 'olderReads' AS INTEGER), 0) AS older_reads,
    CASE slot.n
      WHEN 0 THEN confirmed
      WHEN 1 THEN omitted_confirmed
      ELSE previous_read ->> '$.confirmed'
    END AS confirmed,
    api_sellable, source_route
  FROM price_check
  CROSS JOIN (SELECT 0 AS n UNION ALL SELECT 1 UNION ALL SELECT 2) AS slot
  WHERE store = 'eshop' AND (
    slot.n = 0
    OR (slot.n = 1 AND region = 'us' AND omitted_confirmed != '{}' AND json_type(omitted_confirmed) = 'object')
    OR (slot.n = 2 AND region = 'us' AND source_read_at = last_success_at
      AND COALESCE(CAST(previous_read ->> 'olderReads' AS INTEGER), 0) > 0
      AND COALESCE(CAST(previous_read ->> 'olderDrained' AS INTEGER), 0) = 0
      AND json_type(previous_read, '$.confirmed') = 'object'
      AND previous_read ->> '$.confirmed' != '{}')
  )
  UNION ALL
  SELECT 'eshop', 'us', first_id, confirmed_at, 0, products, 1, 'store_api'
  FROM reseller_link_confirmed WHERE provider = 'eshop:us'
)`;

// Full sweeps settle both titles and prices; deals sweeps confirm prices and block delayed
// full sweeps from attaching newer prices to older titles.
const fullPage = "checks.check_key GLOB 'eshop:all:us:*'";
const dealsPage = "checks.check_key GLOB 'eshop:deals:us:*'";
const usListingPage = `(${fullPage} OR ${dealsPage})`;
const usListingChecks = `FROM ${eshopChecks} AS checks
  WHERE checks.store = 'eshop' AND checks.region = 'us' AND ${usListingPage} AND ${canOrder}`;

// An unchanged confirmation wins price ties just like a snapshot. When full sweeps are
// already guarded by planUsEshopConfirmations, only hot/deals pages need checking here.
export const newerUsEshopPriceSql = (fullPlanned: boolean) => `
  SELECT DISTINCT product.key AS id
  FROM ${eshopChecks} AS checks
  CROSS JOIN json_each(${objectOrEmpty("checks.confirmed")}) AS product
  WHERE checks.store = 'eshop' AND checks.region = 'us'
    AND ${fullPlanned ? dealsPage : usListingPage} AND ${canOrder}
    AND checks.last_success_at >= ?4 AND ${validTime} AND product.value >= ?4`;

export interface UsEshopConfirmed {
  full: ReadonlySet<string>;
  deals: ReadonlySet<string>;
}

// The first observation wins ties, just as a snapshot does. Expand each qualifying map once,
// returning only IDs from this page, separated by full vs deals scope. A successful US page
// replaces its map when last_success_at advances, and olderReadSql increments older_reads
// when mutating confirmed or previous_read in place. Guard both in the write batch so a
// racing full, deals, or older-read confirmation triggers the same replan as a changed link.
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
    SELECT json_group_array(DISTINCT product.key)
    FROM json_each(${objectOrEmpty("checks.confirmed")}) AS product
    WHERE ${validTime} AND product.value >= ?1
      AND product.key IN (SELECT value FROM json_each(?2))
  )`;
  // If one newer full map covers the whole page, tied maps cannot add any IDs.
  // Keep their versions so the batch does not expand them again.
  const { results } = await db
    .prepare(`
    WITH newer AS MATERIALIZED (
      SELECT check_key, last_success_at, older_reads, ${fullPage} AS is_full, ${matches} AS products
      ${usListingChecks} AND checks.last_success_at > ?1
    )
    SELECT * FROM newer
    UNION ALL
    SELECT check_key, last_success_at, older_reads, ${fullPage} AS is_full, CASE
      WHEN EXISTS (SELECT 1 FROM newer WHERE is_full AND json_array_length(products) = ?3) THEN '[]'
      ELSE ${matches} END
    ${usListingChecks} AND checks.last_success_at = ?1
  `)
    .bind(at, page, ids.length)
    .all<{
      check_key: string;
      last_success_at: number;
      older_reads: number;
      is_full: number;
      products: string;
    }>();
  // A racing page can replace its map entirely. Keep every exclusion seen by
  // this sweep across its one retry, for both title resolution and snapshots.
  const seen = new Set<string>();
  const versions: [string, number, number][] = [];
  for (const { check_key, last_success_at, older_reads, is_full, products } of results) {
    const target = is_full ? full : deals;
    for (const id of JSON.parse(products) as string[]) target.add(id);
    const key = `${check_key}\u0000${last_success_at}\u0000${older_reads}`;
    if (!seen.has(key)) {
      seen.add(key);
      versions.push([check_key, last_success_at, older_reads]);
    }
  }
  const guard = db
    .prepare(`
    SELECT json_extract('{}', ?4) FROM ${eshopChecks} AS checks
    CROSS JOIN json_each(${objectOrEmpty("checks.confirmed")}) AS product
    WHERE checks.store = 'eshop' AND checks.region = 'us' AND ${usListingPage} AND ${canOrder}
      AND checks.last_success_at >= ?1
      AND (checks.check_key, checks.last_success_at, checks.older_reads) NOT IN (
        SELECT value->>0, value->>1, value->>2 FROM json_each(?2)
      )
      AND ${validTime} AND product.value >= ?1 AND product.key IN (SELECT value FROM json_each(?3))
  `)
    .bind(at, JSON.stringify(versions), page, staleError);
  return { full, deals, guard };
}
