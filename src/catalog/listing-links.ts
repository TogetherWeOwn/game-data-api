import type { Resolution } from "../stores/catalog-map";
import type { ResellerLinkedProvider, StoreLinkedProvider } from "./model";
import type { LinkOutcome } from "./storelinks";

const observations = `
  observed AS (
    SELECT value->>'id' AS id, value->>'at' AS at, value->>'gameId' AS game_id,
      value->>'title' AS title, value->>'candidates' AS candidates
    FROM json_each(?2)
  )`;

// The watermark also lives on after the review row or link is cleared. This table was originally
// reseller-only, but has the same provider/product key for every listing-linked store. It marks the
// time of the last observation that changed the product's link or review, so an observation is
// accepted when it is not older than that. An unchanged observation is accepted without a write.
const accepted = `
  WITH ${observations}, accepted AS (
    SELECT observed.* FROM observed
    CROSS JOIN reseller_link_judged AS judged
      ON judged.provider = ?1 AND judged.external_id = observed.id AND judged.judged_at <= observed.at
  )`;

// Read the decision after the review mutations, inside the same transaction. An unchanged
// ambiguous review keeps an applied decision, including one committed just before this batch.
const desired = `
  ${accepted}, desired AS (
    SELECT accepted.id, coalesce(accepted.game_id, review.game_id) AS game_id
    FROM accepted
    LEFT JOIN catalog_map_review AS review
      ON review.provider = ?1 AND review.external_id = accepted.id AND review.decision = 'applied'
  )`;

/** Publishes one observation per product, along with its review and any resulting link changes. */
export async function publishCatalogLinks(
  db: D1Database,
  provider: ResellerLinkedProvider | StoreLinkedProvider,
  ids: readonly string[],
  resolution: Resolution,
  observedAt: (productId: string) => number,
): Promise<LinkOutcome> {
  const values = JSON.stringify(
    ids.map((id) => {
      const ambiguous = resolution.ambiguous.get(id);
      return {
        id,
        at: observedAt(id),
        gameId: resolution.mapped.get(id)?.gameId,
        title: ambiguous?.title,
        candidates: ambiguous && JSON.stringify(ambiguous.candidates),
      };
    }),
  );
  const [, , , written, unlinked, counts] = await db.batch<{ linked: number }>([
    // Writes only when this observation would change the product's link or review (or the product
    // has no watermark yet), so a sweep that sees nothing new writes nothing here. The state the
    // later statements would reach is compared with the state now: the link the observation or the
    // unchanged applied decision asks for, and the review row the observation asks for.
    db
      .prepare(`
      WITH ${observations}
      INSERT INTO reseller_link_judged (provider, external_id, judged_at)
      SELECT ?1, observed.id, max(observed.at, coalesce(review.observed_at, observed.at))
      FROM observed
      LEFT JOIN catalog_map_review AS review ON review.provider = ?1 AND review.external_id = observed.id
      LEFT JOIN game_external_ids AS link ON link.provider = ?1 AND link.external_id = observed.id
      LEFT JOIN reseller_link_judged AS judged ON judged.provider = ?1 AND judged.external_id = observed.id
      WHERE judged.provider IS NULL OR (observed.at > judged.judged_at AND (
        link.game_id IS NOT coalesce(observed.game_id, CASE
          WHEN observed.candidates IS NOT NULL AND review.title IS observed.title
            AND review.candidates IS observed.candidates AND review.decision = 'applied' THEN review.game_id END)
        OR (observed.candidates IS NULL AND review.provider IS NOT NULL)
        OR (observed.candidates IS NOT NULL AND (review.provider IS NULL
          OR review.title IS NOT observed.title OR review.candidates IS NOT observed.candidates))
      ))
      ON CONFLICT (provider, external_id) DO UPDATE SET judged_at = excluded.judged_at
      WHERE excluded.judged_at > reseller_link_judged.judged_at
    `)
      .bind(provider, values),
    db
      .prepare(`
      ${accepted}
      INSERT INTO catalog_map_review (provider, external_id, title, candidates, observed_at)
      SELECT ?1, id, title, candidates, at FROM accepted WHERE candidates IS NOT NULL
      ON CONFLICT (provider, external_id) DO UPDATE SET
        title = excluded.title, candidates = excluded.candidates, observed_at = excluded.observed_at,
        decision = NULL, game_id = NULL, confidence = NULL, decided_at = NULL, decided_by = NULL, attempts = 0
      WHERE catalog_map_review.title != excluded.title OR catalog_map_review.candidates != excluded.candidates
    `)
      .bind(provider, values),
    db
      .prepare(`
      ${accepted}
      DELETE FROM catalog_map_review
      WHERE provider = ?1 AND external_id IN (SELECT id FROM accepted WHERE candidates IS NULL)
    `)
      .bind(provider, values),
    db
      .prepare(`
      ${desired}
      INSERT INTO game_external_ids (provider, external_id, game_id, store_game_id)
      SELECT ?1, id, game_id, NULL FROM desired WHERE game_id IS NOT NULL
      ON CONFLICT (provider, external_id) DO UPDATE SET game_id = excluded.game_id
      WHERE game_external_ids.game_id != excluded.game_id
    `)
      .bind(provider, values),
    db
      .prepare(`
      ${desired}
      DELETE FROM game_external_ids
      WHERE provider = ?1 AND external_id IN (SELECT id FROM desired WHERE game_id IS NULL)
    `)
      .bind(provider, values),
    db
      .prepare(`
      WITH ${observations}
      SELECT count(*) AS linked FROM observed
      CROSS JOIN game_external_ids AS links ON links.provider = ?1 AND links.external_id = observed.id
    `)
      .bind(provider, values),
  ]);
  const linked = counts.results[0].linked;
  return {
    linked,
    written: written.meta.changes,
    unmatched: ids.length - linked,
    unlinked: unlinked.meta.changes,
  };
}
