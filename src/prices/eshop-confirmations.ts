// The price_check primary key is (store, region, check_key). Bound full sweeps to the all: prefix.
// A hot sweep confirms prices only, while a full sweep also settles unmatched titles.
const fullPage = "checks.check_key GLOB 'eshop:all:us:*'";
const newerChecks = `FROM price_check AS checks
  WHERE checks.store = 'eshop' AND checks.region = 'us' AND ${fullPage}
    AND checks.last_success_at > ?1`;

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

// Expand each newer map once, returning only IDs from this page. A successful US page
// replaces its map only when last_success_at advances. Guard that read in the write
// batch so a racing confirmation triggers the same replan as a changed catalog link.
export async function planUsEshopConfirmations(
  db: D1Database,
  at: number,
  ids: string[],
  staleError: string,
) {
  const page = JSON.stringify(ids);
  const { results } = await db
    .prepare(`
    SELECT check_key, last_success_at, (
      SELECT json_group_array(product.key) FROM json_each(checks.confirmed) AS product
      WHERE ${validTime} AND product.value > ?1
        AND product.key IN (SELECT value FROM json_each(?2))
    ) AS products ${newerChecks}
  `)
    .bind(at, page)
    .all<{ check_key: string; last_success_at: number; products: string }>();
  const confirmed = new Set<string>();
  const versions = results.map(({ check_key, last_success_at, products }) => {
    for (const id of JSON.parse(products) as string[]) confirmed.add(id);
    return [check_key, last_success_at];
  });
  const guard = db
    .prepare(`
    WITH advanced AS MATERIALIZED (
      SELECT check_key, last_success_at ${newerChecks}
      EXCEPT SELECT value->>0, value->>1 FROM json_each(?2)
    )
    SELECT json_extract('{}', ?4) FROM advanced
    CROSS JOIN price_check AS checks
    CROSS JOIN json_each(checks.confirmed) AS product
    WHERE checks.store = 'eshop' AND checks.region = 'us' AND checks.check_key = advanced.check_key
      AND ${validTime} AND product.value > ?1 AND product.key IN (SELECT value FROM json_each(?3))
  `)
    .bind(at, JSON.stringify(versions), page, staleError);
  return { confirmed, guard };
}
