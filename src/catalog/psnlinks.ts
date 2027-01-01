import type { Offer, OfferMeta, PlanEntry } from "../prices/types";
import { psnTitleKey } from "../subscriptions/sources";
import { normalizeNumericExternalId, type ExternalId } from "./model";

export const derivedPsnLink = "psn_derived = 1";

function reconcile(db: D1Database, products: string, value: string) {
  return [
    db
      .prepare(`
      DELETE FROM game_external_ids
      WHERE provider = 'psn' AND psn_derived = 1 AND external_id IN (${products})
        AND NOT EXISTS (SELECT 1 FROM psn_product_matches WHERE product_id = external_id AND game_id = game_external_ids.game_id)
    `)
      .bind(value),
    db
      .prepare(`
      INSERT INTO game_external_ids (provider, external_id, game_id, psn_derived)
      SELECT DISTINCT 'psn', product_id, game_id, 1 FROM psn_product_matches WHERE product_id IN (${products})
        AND NOT EXISTS (SELECT 1 FROM game_external_ids WHERE provider = 'psn' AND external_id = product_id)
    `)
      .bind(value),
  ];
}

function gridKey(meta?: OfferMeta) {
  return meta?.kind === "game" || meta?.kind === "edition" ? psnTitleKey(meta.title ?? "") : "";
}

export function psnGridRows(offers: readonly Offer[]) {
  return JSON.stringify(
    offers.map(({ productId, meta }) => [productId, gridKey(meta), meta?.psnConceptId]),
  );
}

// Grid observations can veto a detail, even when the price never changes.
export function psnGridStatements(db: D1Database, offers: Offer[], region: string, at: number) {
  if (!offers.length) return [];
  const rows = psnGridRows(offers);
  return [
    db
      .prepare(`
      INSERT INTO psn_product_grids(product_id,region,title_key,concept_id,observed_at)
      SELECT value->>0, ?2, value->>1, value->>2, ?3 FROM json_each(?1) WHERE true
      ON CONFLICT(product_id,region) DO UPDATE SET
        concept_id=excluded.concept_id,
        title_key=CASE WHEN excluded.observed_at = psn_product_grids.observed_at
          THEN '' ELSE excluded.title_key END, observed_at=excluded.observed_at
      WHERE excluded.observed_at > psn_product_grids.observed_at
        OR (excluded.observed_at = psn_product_grids.observed_at AND (excluded.title_key <> psn_product_grids.title_key OR excluded.concept_id IS NOT psn_product_grids.concept_id))
    `)
      .bind(rows, region, at),
    ...reconcile(db, "SELECT value->>0 FROM json_each(?)", rows),
  ];
}

export function psnDetailStatements(
  db: D1Database,
  offer: Offer,
  entry: PlanEntry,
  region: string,
  at: number,
) {
  const { productId, meta } = offer;

  // The grid can rule out a match. Only a validated detail supplies a concept.
  const grid = entry.known?.[productId];
  const title = psnTitleKey(meta?.title ?? "");
  // Older queued requests may predate grid persistence. Never overwrite a live grid.
  return [
    ...(grid
      ? [
          db
            .prepare(`
      INSERT OR IGNORE INTO psn_product_grids(product_id, region, title_key, observed_at)
      VALUES (?, ?, ?, -1)
    `)
            .bind(productId, region, gridKey(grid)),
        ]
      : []),
    db
      .prepare(`
      INSERT INTO psn_product_concepts (product_id, region, concept_id, title_key, observed_at)
      VALUES (?1, ?2, ?3, ?4, ?5)
      ON CONFLICT(product_id, region) DO UPDATE SET
        concept_id = CASE WHEN psn_product_concepts.observed_at = excluded.observed_at
          THEN '' ELSE excluded.concept_id END,
        title_key = excluded.title_key, observed_at = excluded.observed_at
      WHERE psn_product_concepts.observed_at < excluded.observed_at
        OR (psn_product_concepts.observed_at = excluded.observed_at AND
          (psn_product_concepts.title_key <> excluded.title_key OR psn_product_concepts.concept_id <> excluded.concept_id))
    `)
      .bind(productId, region, meta?.psnConceptId ?? "", title, at),
    ...reconcile(db, "SELECT product_id FROM psn_product_concepts WHERE product_id = ?", productId),
  ];
}

// Keep competing claims even when game_external_ids already has an owner. Revisit
// both old and new concepts so withdrawal of a losing claim can restore a match.
export async function psnCatalogStatements(
  db: D1Database,
  page: { gameId: string; ids: ExternalId[] }[],
  existing: string[],
  metadataOnly: boolean,
  previous: ExternalId[],
) {
  const statements: D1PreparedStatement[] = [];
  const previousSkus = previous
    .filter((id) => id.provider === "psn" && !normalizeNumericExternalId(id.external_id))
    .map((id) => id.external_id);
  const claims = page.map(({ gameId, ids }) => {
    const concepts: string[] = [];
    for (const { provider, external_id } of ids) {
      if (provider !== "psn") continue;
      if (normalizeNumericExternalId(external_id)) concepts.push(external_id);
    }
    return { gameId, concepts };
  });
  if (previousSkus.length)
    statements.push(
      ...reconcile(db, "SELECT value FROM json_each(?)", JSON.stringify(previousSkus)),
    );

  const affected = new Set(claims.flatMap(({ concepts }) => concepts));
  if (existing.length) {
    const { results } = await db
      .prepare(`
      SELECT concept_id FROM psn_concept_claims WHERE game_id IN (SELECT value FROM json_each(?1))
      UNION SELECT external_id FROM game_external_ids INDEXED BY game_external_ids_game
        WHERE game_id IN (SELECT value FROM json_each(?1)) AND provider = 'psn' AND external_id GLOB '[0-9]*'
    `)
      .bind(JSON.stringify(existing))
      .all<{ concept_id: string }>();
    for (const { concept_id } of results) affected.add(concept_id);
  }
  if (!affected.size) return statements;

  if (!metadataOnly) {
    const values = JSON.stringify(claims);
    statements.push(
      db
        .prepare(`
        DELETE FROM psn_concept_claims WHERE game_id IN (SELECT value->>'gameId' FROM json_each(?1))
          AND (game_id, concept_id) NOT IN (
            SELECT incoming.value->>'gameId', concept.value FROM json_each(?1) AS incoming
            CROSS JOIN json_each(incoming.value, '$.concepts') AS concept
          )
      `)
        .bind(values),
      db
        .prepare(`
        INSERT INTO psn_concept_claims (game_id, concept_id)
        SELECT incoming.value->>'gameId', concept.value FROM json_each(?) AS incoming
        CROSS JOIN json_each(incoming.value, '$.concepts') AS concept
        WHERE NOT EXISTS (SELECT 1 FROM psn_concept_claims
          WHERE game_id = incoming.value->>'gameId' AND concept_id = concept.value)
        ON CONFLICT DO NOTHING
      `)
        .bind(values),
    );
  }
  const products =
    "SELECT product_id FROM psn_product_concepts WHERE concept_id IN (SELECT value FROM json_each(?))";
  return [...statements, ...reconcile(db, products, JSON.stringify([...affected]))];
}

export function finishPsnReplay(db: D1Database) {
  return [
    db.prepare("DELETE FROM psn_claim_replay"),
    db.prepare(`
      INSERT INTO game_external_ids(provider,external_id,game_id,psn_derived)
      SELECT DISTINCT 'psn', product_id, game_id, 1 FROM psn_product_matches
      WHERE changes() > 0
      ON CONFLICT DO NOTHING
    `),
  ];
}
