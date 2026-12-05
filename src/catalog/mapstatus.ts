import type { WorkerEnv } from "../env";
import { HttpError, json } from "../http";
import type { Route } from "../routes";

const REVIEW_PAGE = 200;
const COVERAGE_PAGE = 8_000;
const COVERAGE_PAUSE_MS = 175;
const STATUS_KEY = "catalog/mapping-status.json";

interface Coverage {
  store: string;
  priced: number;
  mapped: number;
}

interface MappingStatus {
  computed_at: string | null;
  stores: (Coverage & { mappedPercent: number | null; reviewPending: number })[];
}

interface CoverageProduct {
  store: string;
  product_id: string;
  last_region: string;
  regions: number;
  priced: 0 | 1;
  mapped: 0 | 1;
}

/** Leave room for live reads between bounded primary-key ranges. */
async function readCoverage(db: D1Database, pageSize: number) {
  const counts = new Map<string, Coverage>();
  let after: CoverageProduct | undefined;
  let lastPriced: CoverageProduct | undefined;
  let rowsRead = 0;
  for (;;) {
    const lower = after ? "WHERE (store, product_id, region) > (?2, ?3, ?4)" : "";
    const cursor = after ? [after.store, after.product_id, after.last_region] : [];
    const { results, meta } = await db.prepare(
      `SELECT p.store, p.product_id, max(p.region) AS last_region, count(*) AS regions,
         max(p.status = 'priced') AS priced, CASE WHEN max(p.status = 'priced') THEN EXISTS (
         SELECT 1 FROM game_external_ids WHERE provider = p.store AND external_id = p.product_id
       ) ELSE 0 END AS mapped
       FROM (
         SELECT store, product_id, region, status FROM price_current ${lower}
         ORDER BY store, product_id, region LIMIT ?1
       ) AS p GROUP BY p.store, p.product_id ORDER BY p.store, p.product_id`,
    ).bind(pageSize, ...cursor).all<CoverageProduct>();
    rowsRead += meta.rows_read;
    let regions = 0;
    for (const row of results) {
      regions += row.regions;
      // The boundary product can span pages, including pages with no priced region.
      if (!row.priced || (row.store === lastPriced?.store && row.product_id === lastPriced.product_id)) continue;
      const current = counts.get(row.store) ?? { store: row.store, priced: 0, mapped: 0 };
      current.priced += 1;
      current.mapped += row.mapped;
      counts.set(row.store, current);
      lastPriced = row;
    }
    if (regions < pageSize) return { coverage: [...counts.values()], rowsRead };
    after = results.at(-1);
    // One scan per page leaves room to shorten the pause within D1's shared ten-second window.
    await new Promise<void>((resolve) => setTimeout(resolve, COVERAGE_PAUSE_MS));
  }
}

/** Publish a complete snapshot once per cron slot, keeping the previous one if a page fails. */
export async function snapshotMappingStatus(env: Pick<WorkerEnv, "DB" | "DATA">, at: number, pageSize = COVERAGE_PAGE) {
  const usage = { d1_rows_read: 0, r2_heads: 1, r2_puts: 0 };
  const previous = await env.DATA.head(STATUS_KEY);
  if (Number(previous?.customMetadata?.at ?? 0) >= at) return usage;
  const { coverage, rowsRead } = await readCoverage(env.DB, pageSize);
  const review = await env.DB.prepare("SELECT provider, count(*) AS pending FROM catalog_map_review GROUP BY provider ORDER BY provider")
    .all<{ provider: string; pending: number }>();
  usage.d1_rows_read = rowsRead + review.meta.rows_read;
  const pending = new Map(review.results.map((row) => [row.provider, row.pending]));
  const stores: MappingStatus["stores"] = coverage.map((row) => ({
    store: row.store,
    priced: row.priced,
    mapped: row.mapped,
    mappedPercent: Math.round((1000 * row.mapped) / row.priced) / 10,
    reviewPending: pending.get(row.store) ?? 0,
  }));
  for (const [store, count] of pending) {
    if (!stores.some((row) => row.store === store)) stores.push({ store, priced: 0, mapped: 0, mappedPercent: null, reviewPending: count });
  }
  const payload = JSON.stringify({ computed_at: new Date(at).toISOString(), stores } satisfies MappingStatus);
  const put = (object: R2Object | null) => {
    usage.r2_puts++;
    return env.DATA.put(STATUS_KEY, payload, {
      customMetadata: { at: String(at) },
      onlyIf: object ? { etagMatches: object.etag } : { etagDoesNotMatch: "*" },
    });
  };
  if (await put(previous)) return usage;
  usage.r2_heads++;
  const current = await env.DATA.head(STATUS_KEY);
  if (Number(current?.customMetadata?.at ?? 0) < at && !(await put(current))) {
    throw new Error("Mapping status snapshot changed during refresh");
  }
  return usage;
}

async function status(data: R2Bucket): Promise<MappingStatus> {
  return await (await data.get(STATUS_KEY))?.json<MappingStatus>() ?? { computed_at: null, stores: [] };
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
  { method: "GET", pattern: "/v1/catalog/mappings/status", auth: "admin", handler: async (c) => json(await status(c.env.DATA)) },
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
