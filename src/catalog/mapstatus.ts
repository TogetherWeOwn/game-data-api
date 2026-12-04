import type { WorkerEnv } from "../env";
import { HttpError, json } from "../http";
import type { Route } from "../routes";

const REVIEW_PAGE = 200;
const COVERAGE_PAGE = 8_000;
const COVERAGE_PAUSE_MS = 250;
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

/** Split the hourly scan so live queries can run between small primary-key ranges. */
async function readCoverage(db: D1Database, pageSize: number): Promise<Coverage[]> {
  const counts = new Map<string, Coverage>();
  type Cursor = { store: string; product_id: string };
  let after: Cursor | null = null;
  for (;;) {
    const lower: string = after ? "(store, product_id) > (?1, ?2)" : "(store, product_id) >= (?1, ?2)";
    const start: [string, string] = [after?.store ?? "", after?.product_id ?? ""];
    const end: Cursor | null = await db.prepare(
      `SELECT store, product_id FROM price_current WHERE ${lower}
       ORDER BY store, product_id, region LIMIT 1 OFFSET ?3`,
    ).bind(...start, pageSize - 1).first<Cursor>();
    // Include the end product's remaining regions here. Each product belongs to one page.
    const upper = end ? " AND (store, product_id) <= (?3, ?4)" : "";
    const args = end ? [...start, end.store, end.product_id] : start;
    const { results } = await db.prepare(
      `SELECT c.store, count(*) AS priced, count(ids.game_id) AS mapped
       FROM (
         SELECT DISTINCT store, product_id FROM price_current WHERE ${lower}${upper} AND status = 'priced'
       ) AS c
       LEFT JOIN game_external_ids AS ids ON ids.provider = c.store AND ids.external_id = c.product_id
       GROUP BY c.store ORDER BY c.store`,
    ).bind(...args).all<Coverage>();
    for (const row of results) {
      const current = counts.get(row.store);
      if (current) {
        current.priced += row.priced;
        current.mapped += row.mapped;
      } else {
        counts.set(row.store, row);
      }
    }
    if (end === null) return [...counts.values()];
    after = end;
    // Leave room for customer queries in D1's shared ten-second resource window.
    await new Promise<void>((resolve) => setTimeout(resolve, COVERAGE_PAUSE_MS));
  }
}

/** Publish a complete snapshot once per cron slot, keeping the previous one if a page fails. */
export async function snapshotMappingStatus(env: Pick<WorkerEnv, "DB" | "DATA">, at: number, pageSize = COVERAGE_PAGE): Promise<void> {
  const previous = await env.DATA.head(STATUS_KEY);
  if (Number(previous?.customMetadata?.at ?? 0) >= at) return;
  const coverage = await readCoverage(env.DB, pageSize);
  const review = await env.DB.prepare("SELECT provider, count(*) AS pending FROM catalog_map_review GROUP BY provider ORDER BY provider")
    .all<{ provider: string; pending: number }>();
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
  const put = (object: R2Object | null) => env.DATA.put(STATUS_KEY, payload, {
    customMetadata: { at: String(at) },
    onlyIf: object ? { etagMatches: object.etag } : { etagDoesNotMatch: "*" },
  });
  if (await put(previous)) return;
  const current = await env.DATA.head(STATUS_KEY);
  if (Number(current?.customMetadata?.at ?? 0) < at && !(await put(current))) {
    throw new Error("Mapping status snapshot changed during refresh");
  }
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
