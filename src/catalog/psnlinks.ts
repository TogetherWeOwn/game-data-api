import type { Offer, PlanEntry } from "../prices/types";
import { psnTitleKey } from "../subscriptions/sources";
import { normalizeNumericExternalId, type ExternalId } from "./model";

// A SKU with detail evidence is derived. A direct IGDB claim takes ownership by
// removing that evidence in the same transaction. Never replace a direct link.
export const derivedPsnLink = `provider = 'psn' AND EXISTS (
  SELECT 1 FROM psn_product_concepts WHERE product_id = external_id
)`;

function reconcile(db: D1Database, products: string, value: string) {
  return [
    db
      .prepare(`
      DELETE FROM game_external_ids
      WHERE provider = 'psn' AND external_id IN (${products})
        AND NOT EXISTS (SELECT 1 FROM psn_product_matches WHERE product_id = external_id AND game_id = game_external_ids.game_id)
    `)
      .bind(value),
    db
      .prepare(`
      INSERT INTO game_external_ids (provider, external_id, game_id)
      SELECT DISTINCT 'psn', product_id, game_id FROM psn_product_matches WHERE product_id IN (${products})
        AND NOT EXISTS (SELECT 1 FROM game_external_ids WHERE provider = 'psn' AND external_id = product_id)
    `)
      .bind(value),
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
  if (!meta?.psnConceptId) return [];
  // The grid can rule out a match. Only a validated detail supplies a concept.
  const grid = entry.known?.[productId];
  const title = psnTitleKey(meta.title ?? "");
  const conflict =
    (grid?.kind && grid.kind !== "game" && grid.kind !== "edition") ||
    (grid?.title && psnTitleKey(grid.title) !== title);
  return [
    db
      .prepare(`
      INSERT INTO psn_product_concepts (product_id, region, concept_id, title_key, observed_at)
      SELECT ?1, ?2, ?3, ?4, ?5 WHERE NOT EXISTS (
        SELECT 1 FROM game_external_ids WHERE provider = 'psn' AND external_id = ?1 AND NOT (${derivedPsnLink})
      )
      ON CONFLICT(product_id, region) DO UPDATE SET
        concept_id = excluded.concept_id, title_key = excluded.title_key, observed_at = excluded.observed_at
      WHERE psn_product_concepts.observed_at < excluded.observed_at
    `)
      .bind(productId, region, meta.psnConceptId, conflict ? "" : title, at),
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
) {
  const statements: D1PreparedStatement[] = [];
  const direct: string[] = [];
  const claims = page.map(({ gameId, ids }) => {
    const concepts: string[] = [];
    for (const { provider, external_id } of ids) {
      if (provider !== "psn") continue;
      if (normalizeNumericExternalId(external_id)) concepts.push(external_id);
      else direct.push(external_id);
    }
    return { gameId, concepts };
  });
  if (direct.length)
    statements.push(
      db
        .prepare(
          "DELETE FROM psn_product_concepts WHERE product_id IN (SELECT value FROM json_each(?))",
        )
        .bind(JSON.stringify(direct)),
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
