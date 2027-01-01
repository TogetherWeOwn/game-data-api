import { guardPcStoreEvidence, type Resolution } from "../stores/catalog-map";
import type { ResellerLinkedProvider, StoreLinkedProvider } from "./model";
import type { LinkOutcome } from "./storelinks";

// Older evidence than this, such as a stored slug, moves its product's own `judged_at` instead.
const KEEP_CONFIRMED_MS = 86_400_000;

export const keptSince = `(SELECT max(confirmed_at) - ${KEEP_CONFIRMED_MS} FROM reseller_link_confirmed WHERE provider = ?1)`;

/** What the links were judged by: a listing page, or the stored slug of a product, or its 404. */
export type LinkEvidence = "page" | "slug" | "gone";

/** The start of each statement below, from what a page says about its products. */
export function listingQueries(observedCtes: string) {
  const observations = `
  confirmed AS MATERIALIZED (
    SELECT product.key AS id, max(product.value) AS at
    FROM reseller_link_confirmed AS batch CROSS JOIN json_each(batch.products) AS product
    WHERE batch.provider = ?1 AND batch.confirmed_at >= ?3
    GROUP BY product.key
  ), ${observedCtes}`;
  const accepted = `
  WITH ${observations}, accepted AS (
    SELECT observed.* FROM observed
    CROSS JOIN reseller_link_judged AS judged
      ON judged.provider = ?1 AND judged.external_id = observed.id AND judged.judged_at <= observed.at
    LEFT JOIN confirmed ON confirmed.id = observed.id
    WHERE confirmed.at IS NULL OR confirmed.at <= observed.at
  )`;
  const desired = `
  ${accepted}, desired AS (
    SELECT accepted.id, coalesce(accepted.game_id, review.game_id) AS game_id
    FROM accepted
    LEFT JOIN catalog_map_review AS review
      ON review.provider = ?1 AND review.external_id = accepted.id AND review.decision = 'applied'
  )`;
  return { observations, accepted, desired };
}

function queries(observed: string) {
  // Another read can change the stored slug before this transaction. A slug counts only while it is
  // still the stored one, and a 404 only while it has left no slug.
  return listingQueries(`observed AS (${observed}
    WHERE CASE value->>'evidence'
      WHEN 'slug' THEN EXISTS (SELECT 1 FROM store_product_slug
        WHERE store = ?1 AND product_id = value->>'id' AND observed_at = value->>'at')
      WHEN 'gone' THEN NOT EXISTS (SELECT 1 FROM store_product_slug
        WHERE store = ?1 AND product_id = value->>'id')
      ELSE true END
  )`);
}

const ordinary = queries(`
    SELECT value->>'id' AS id, value->>'at' AS at, value->>'gameId' AS game_id,
      value->>'title' AS title, value->>'candidates' AS candidates
    FROM json_each(?2)`);

// `kept` is a link that the listing neither proves nor contradicts. Once a product has a review,
// the review decides. The batch that writes the links also reads them here, so a page that removed
// one first wins. Only a page with such a product pays for that.
const keeping = queries(`
    SELECT value->>'id' AS id, value->>'at' AS at,
      CASE WHEN kept.provider IS NULL THEN value->>'gameId' ELSE value->'keep'->>'gameId' END AS game_id,
      value->>'title' AS title, CASE WHEN kept.provider IS NULL THEN value->>'candidates' END AS candidates
    FROM json_each(?2)
    LEFT JOIN game_external_ids AS kept
      ON kept.provider = ?1 AND kept.external_id = value->'keep'->>'id'
      AND value->'keep'->>'gameId' IN (kept.game_id, (SELECT merged_into FROM games WHERE id = kept.game_id))
      AND NOT EXISTS (SELECT 1 FROM catalog_map_review WHERE provider = ?1 AND external_id = kept.external_id)`);

/** The statements of one transaction, for callers that must commit more with the links. */
export function catalogLinkStatements(
  db: D1Database,
  provider: ResellerLinkedProvider | StoreLinkedProvider,
  ids: readonly string[],
  resolution: Resolution,
  observedAt: (productId: string) => number,
  evidence: LinkEvidence = "page",
): D1PreparedStatement[] {
  const values = JSON.stringify(
    ids.map((id) => {
      const ambiguous = resolution.ambiguous.get(id);
      return {
        id,
        at: observedAt(id),
        evidence,
        gameId: resolution.mapped.get(id)?.gameId,
        title: ambiguous?.title,
        candidates: ambiguous && JSON.stringify(ambiguous.candidates),
        keep: ambiguous?.keep && { id, gameId: ambiguous.keep },
      };
    }),
  );
  // `confirmed` needs the oldest read. Finding it in SQL reads the whole page again in each statement.
  const mayKeep = ids.some((id) => resolution.ambiguous.get(id)?.keep !== undefined);
  return observationStatements(
    db,
    provider,
    values,
    Math.min(...ids.map(observedAt)),
    mayKeep ? keeping : ordinary,
    ids.filter((id) => resolution.ambiguous.get(id)?.disputed),
    ids.some((id) => resolution.ambiguous.has(id)),
  );
}

export function observationStatements(
  db: D1Database,
  provider: ResellerLinkedProvider | StoreLinkedProvider | "eshop",
  values: string,
  oldestAt: number,
  { observations, accepted, desired }: ReturnType<typeof listingQueries>,
  disputed: string[] = [],
  mayHaveCandidates = true,
): D1PreparedStatement[] {
  const page = [provider, values, oldestAt];
  return [
    db
      .prepare(`
      WITH ${observations}
      INSERT INTO reseller_link_judged (provider, external_id, judged_at)
      SELECT ?1, observed.id, max(observed.at, coalesce(review.observed_at, observed.at))
      FROM observed
      LEFT JOIN catalog_map_review AS review ON review.provider = ?1 AND review.external_id = observed.id
      LEFT JOIN game_external_ids AS link ON link.provider = ?1 AND link.external_id = observed.id
      LEFT JOIN reseller_link_judged AS judged ON judged.provider = ?1 AND judged.external_id = observed.id
      LEFT JOIN confirmed ON confirmed.id = observed.id
      WHERE judged.provider IS NULL OR (observed.at > judged.judged_at
        AND (confirmed.at IS NULL OR confirmed.at <= observed.at) AND (
        observed.at < ${keptSince}
        OR link.game_id IS NOT coalesce(observed.game_id, CASE
          WHEN observed.candidates IS NOT NULL AND review.title IS observed.title
            AND review.candidates IS observed.candidates AND review.decision = 'applied' THEN review.game_id END)
        OR (observed.candidates IS NULL AND review.provider IS NOT NULL)
        OR (observed.candidates IS NOT NULL AND (review.provider IS NULL
          OR review.title IS NOT observed.title OR review.candidates IS NOT observed.candidates))
      ))
      ON CONFLICT (provider, external_id) DO UPDATE SET judged_at = excluded.judged_at
      WHERE excluded.judged_at > reseller_link_judged.judged_at
    `)
      .bind(...page),
    // A dispute invalidates automatic decisions. A manual judgment still
    // answers the same question until the title or candidates change.
    // Skip the accepted-page scan when no observation can create a review.
    db
      .prepare(`
      ${accepted}
      INSERT INTO catalog_map_review (provider, external_id, title, candidates, observed_at,
        decision, decided_at, decided_by)
      SELECT ?1, id, title, candidates, at, CASE WHEN held THEN 'review' END,
        CASE WHEN held THEN at END, CASE WHEN held THEN 'disputed_pc_id' END
      FROM (SELECT *, id IN (SELECT value FROM json_each(?4)) AS held FROM accepted)
      WHERE ?5 AND candidates IS NOT NULL
      ON CONFLICT (provider, external_id) DO UPDATE SET
        title = excluded.title, candidates = excluded.candidates, observed_at = excluded.observed_at,
        decision = excluded.decision, game_id = NULL, confidence = NULL,
        decided_at = excluded.decided_at, decided_by = excluded.decided_by, attempts = 0
      WHERE catalog_map_review.title != excluded.title OR catalog_map_review.candidates != excluded.candidates
        OR (catalog_map_review.decided_by IS NOT 'manual' AND
          (catalog_map_review.decided_by IS 'disputed_pc_id') != (excluded.decided_by IS 'disputed_pc_id'))
    `)
      .bind(...page, JSON.stringify(disputed), Number(mayHaveCandidates)),
    db
      .prepare(`
      ${accepted}
      DELETE FROM catalog_map_review
      WHERE provider = ?1 AND external_id IN (SELECT id FROM accepted WHERE candidates IS NULL)
    `)
      .bind(...page),
    db
      .prepare(`
      ${desired}
      INSERT INTO game_external_ids (provider, external_id, game_id, store_game_id)
      SELECT ?1, id, game_id, NULL FROM desired WHERE game_id IS NOT NULL
      ON CONFLICT (provider, external_id) DO UPDATE SET game_id = excluded.game_id
      WHERE game_external_ids.game_id != excluded.game_id
    `)
      .bind(...page),
    // D1 meta.changes includes trigger writes. SQLite changes() counts only the links.
    db.prepare("SELECT changes() AS changed"),
    db
      .prepare(`
      ${desired}
      DELETE FROM game_external_ids
      WHERE provider = ?1 AND external_id IN (SELECT id FROM desired WHERE game_id IS NULL)
    `)
      .bind(...page),
    db.prepare("SELECT changes() AS changed"),
    db
      .prepare(`
      WITH ${observations}
      SELECT count(*) AS linked FROM observed
      CROSS JOIN game_external_ids AS links ON links.provider = ?1 AND links.external_id = observed.id
    `)
      .bind(...page),
    db
      .prepare(`
      WITH ${observations}
      INSERT INTO reseller_link_confirmed (provider, confirmed_at, first_id, products)
      SELECT ?1, max(observed.at), min(observed.id), json_group_object(observed.id, observed.at)
      FROM observed
      CROSS JOIN reseller_link_judged AS judged
        ON judged.provider = ?1 AND judged.external_id = observed.id AND judged.judged_at < observed.at
      LEFT JOIN confirmed ON confirmed.id = observed.id
      WHERE confirmed.at IS NULL OR confirmed.at < observed.at
      HAVING count(*) > 0
      ON CONFLICT (provider, confirmed_at, first_id) DO UPDATE SET
        products = json_patch(products, excluded.products)
      WHERE reseller_link_confirmed.products IS NOT excluded.products
    `)
      .bind(...page),
    db
      .prepare(
        `DELETE FROM reseller_link_confirmed WHERE provider = ?1 AND confirmed_at < ${keptSince}`,
      )
      .bind(provider),
  ];
}

export async function publishCatalogLinks(
  db: D1Database,
  provider: ResellerLinkedProvider | StoreLinkedProvider,
  ids: readonly string[],
  source: Resolution | (() => Promise<Resolution>),
  observedAt: (productId: string) => number,
  evidence?: LinkEvidence,
): Promise<LinkOutcome> {
  const publish = async (resolution: Resolution) => {
    const guards = resolution.pcStores ? guardPcStoreEvidence(db, resolution.pcStores) : [];
    const writes = catalogLinkStatements(db, provider, ids, resolution, observedAt, evidence);
    return (await db.batch<{ linked: number; changed: number }>([...guards, ...writes])).slice(
      guards.length,
    );
  };
  const results =
    typeof source === "function"
      ? await publish(await source()).catch(async (error: unknown) => {
          if (
            !(error instanceof Error) ||
            !error.message.includes("UNIQUE constraint failed: catalog_refresh_lock.id")
          )
            throw error;
          return publish(await source());
        })
      : await publish(source);
  return linkOutcome(ids.length, results);
}

export async function publishObservations(
  db: D1Database,
  provider: ResellerLinkedProvider | StoreLinkedProvider | "eshop",
  count: number,
  values: string,
  oldestAt: number,
  querySet: ReturnType<typeof listingQueries>,
): Promise<LinkOutcome> {
  return publishLinks(db, count, observationStatements(db, provider, values, oldestAt, querySet));
}

async function publishLinks(
  db: D1Database,
  count: number,
  statements: D1PreparedStatement[],
): Promise<LinkOutcome> {
  return linkOutcome(
    count,
    await db.batch<{ linked: number; changed: number }>(statements),
  );
}

function linkOutcome(
  count: number,
  results: D1Result<{ linked: number; changed: number }>[],
): LinkOutcome {
  const [, , , , written, , unlinked, counts] = results;
  const linked = counts.results[0].linked;
  return {
    linked,
    written: written.results[0].changed,
    unmatched: count - linked,
    unlinked: unlinked.results[0].changed,
  };
}
