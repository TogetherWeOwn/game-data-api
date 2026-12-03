import { HttpError, json } from "../http";
import type { Route } from "../routes";

const REVIEW_PAGE = 200;

/**
 * Operator view of cross-store mapping coverage (GDA-MAP): per store, the products priced in any
 * region, how many of them are linked to a catalog game, and how many wait on the review list.
 * Reads every priced row once, so it is an admin route, never on a customer path.
 */
async function status(db: D1Database) {
  const [coverage, review] = await db.batch<{ store: string; priced: number; mapped: number } | { provider: string; pending: number }>([
    db.prepare(
      `SELECT c.store, count(*) AS priced, count(ids.game_id) AS mapped
       FROM (SELECT DISTINCT store, product_id FROM price_current WHERE status = 'priced') AS c
       LEFT JOIN game_external_ids AS ids ON ids.provider = c.store AND ids.external_id = c.product_id
       GROUP BY c.store ORDER BY c.store`,
    ),
    db.prepare("SELECT provider, count(*) AS pending FROM catalog_map_review GROUP BY provider"),
  ]);
  const pending = new Map((review.results as { provider: string; pending: number }[]).map((row) => [row.provider, row.pending]));
  const stores = (coverage.results as { store: string; priced: number; mapped: number }[]).map((row) => ({
    store: row.store,
    priced: row.priced,
    mapped: row.mapped,
    mappedPercent: row.priced === 0 ? null : Math.round((1000 * row.mapped) / row.priced) / 10,
    reviewPending: pending.get(row.store) ?? 0,
  }));
  for (const [store, count] of pending) {
    if (!stores.some((row) => row.store === store)) stores.push({ store, priced: 0, mapped: 0, mappedPercent: null, reviewPending: count });
  }
  return { stores };
}

interface ReviewRow {
  external_id: string;
  title: string;
  candidates: string;
  observed_at: number;
}

/** One store's review list: products left unmapped because their title names several games. */
async function review(db: D1Database, store: string, after: string) {
  const { results } = await db
    .prepare(
      `SELECT external_id, title, candidates, observed_at FROM catalog_map_review
       WHERE provider = ?1 AND external_id > ?2 ORDER BY external_id LIMIT ${REVIEW_PAGE}`,
    )
    .bind(store, after)
    .all<ReviewRow>();
  const ids = [...new Set(results.flatMap((row) => JSON.parse(row.candidates) as string[]))];
  const names = new Map(
    (await db.prepare("SELECT id, display_name FROM games WHERE id IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(ids)).all<{ id: string; display_name: string }>())
      .results.map((row) => [row.id, row.display_name]),
  );
  return {
    data: results.map((row) => ({
      productId: row.external_id,
      title: row.title,
      observedAt: new Date(row.observed_at).toISOString(),
      candidates: (JSON.parse(row.candidates) as string[]).map((id) => ({ gameId: id, name: names.get(id) ?? null })),
    })),
    next: results.length === REVIEW_PAGE ? results[results.length - 1].external_id : null,
  };
}

export const mappingRoutes: Route[] = [
  { method: "GET", pattern: "/v1/catalog/mappings/status", auth: "admin", handler: async (c) => json(await status(c.env.DB)) },
  {
    method: "GET",
    pattern: "/v1/catalog/mappings/review/:store",
    auth: "admin",
    handler: async (c) => {
      const store = c.params.store;
      if (!/^[a-z0-9]{1,32}$/.test(store)) throw new HttpError(400, "invalid_store", "store must be a store name");
      return json(await review(c.env.DB, store, c.url.searchParams.get("after") ?? ""));
    },
  },
];
