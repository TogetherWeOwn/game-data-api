// The price_check primary key is (store, region, check_key). Bound full sweeps to the all: prefix.
// A hot sweep confirms prices only, while a full sweep also settles unmatched titles.
const fullPage = "checks.check_key GLOB 'eshop:all:us:*'";
const fullChecks = `FROM price_check AS checks
  WHERE checks.store = 'eshop' AND checks.region = 'us' AND ${fullPage}`;

// Match parseConfirmed. SQLite compares text (including JSON objects) above any number.
const validTime = `product.type IN ('integer', 'real') AND product.value <= ${Number.MAX_SAFE_INTEGER}
    AND product.value = CAST(product.value AS INTEGER)`;

// Hot confirmations always stay in the price transaction. Without a title plan the
// snapshot must also check full pages, including dynamically split slices.
export const newerUsEshopPriceSql = (fullPlanned: boolean) => `
  SELECT product.key FROM price_check AS checks CROSS JOIN json_each(checks.confirmed) AS product
  WHERE checks.store = 'eshop' AND checks.region = 'us'
    ${fullPlanned ? `AND NOT (${fullPage})` : ""}
    AND checks.last_success_at > ?4 AND ${validTime} AND product.value > ?4`;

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
  const confirmed = new Set(previouslyConfirmed);
  const versions = results.map(({ check_key, last_success_at, products }) => {
    for (const id of JSON.parse(products) as string[]) confirmed.add(id);
    return [check_key, last_success_at];
  });
  const guard = db
    .prepare(`
    WITH advanced AS MATERIALIZED (
      SELECT check_key, last_success_at ${fullChecks} AND checks.last_success_at >= ?1
      EXCEPT SELECT value->>0, value->>1 FROM json_each(?2)
    )
    SELECT json_extract('{}', ?4) FROM advanced
    CROSS JOIN price_check AS checks
    CROSS JOIN json_each(checks.confirmed) AS product
    WHERE checks.store = 'eshop' AND checks.region = 'us' AND checks.check_key = advanced.check_key
      AND ${validTime} AND product.value >= ?1 AND product.key IN (SELECT value FROM json_each(?3))
  `)
    .bind(at, JSON.stringify(versions), page, staleError);
  return { confirmed, guard };
}
