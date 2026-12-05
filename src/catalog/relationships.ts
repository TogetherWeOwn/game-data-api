import type { D1Reader } from "../env";
import { MAX_MERGE_HOPS } from "../stores/catalog-map";

export const RELATIONSHIPS = ["dlc_for", "edition_of", "contains"] as const;
export const PRODUCT_KINDS = ["base_game", "dlc", "edition", "bundle"] as const;
export const PRODUCT_NAMESPACES = ["app", "bundle", "product"] as const;
export const RELATIONSHIP_STORES = ["steam", "xbox"] as const;

type Store = (typeof RELATIONSHIP_STORES)[number];
type Relation = (typeof RELATIONSHIPS)[number];
type ProductKind = (typeof PRODUCT_KINDS)[number];
type Namespace = (typeof PRODUCT_NAMESPACES)[number];

interface EdgeRow {
  store: Store;
  relation: Relation;
  subject_namespace: Namespace;
  subject_id: string;
  subject_kind: ProductKind;
  object_id: string;
  object_kind: ProductKind;
  checked_on: string;
}

function relationshipView(row: EdgeRow) {
  const { store, relation, subject_namespace, subject_id, subject_kind, object_id, object_kind, checked_on } = row;
  return {
    store,
    relation,
    subject: { namespace: subject_namespace, id: subject_id, kind: subject_kind },
    object: { namespace: store === "steam" ? "app" : "product", id: object_id, kind: object_kind },
    source_url: store === "steam"
      ? `https://store.steampowered.com/${subject_namespace}/${subject_id}/`
      : `https://www.xbox.com/en-US/games/store/_/${subject_id}`,
    source_market: "US",
    checked_on,
  };
}

/** Resolve the game and its store-ID evidence in one snapshot, including catalog aliases. */
export async function getProductRelationships(db: D1Reader, id: string) {
  const { results } = await db.prepare(`
    WITH RECURSIVE chain(id, hops) AS (
      SELECT ?, 0
      UNION ALL
      SELECT games.merged_into, chain.hops + 1 FROM chain JOIN games ON games.id = chain.id
      WHERE games.merged_into IS NOT NULL AND chain.hops < ${MAX_MERGE_HOPS}
    ), canonical AS MATERIALIZED (
      SELECT chain.id FROM chain JOIN games ON games.id = chain.id WHERE games.merged_into IS NULL
    ), identities(id, hops) AS (
      SELECT id, 0 FROM canonical
      UNION ALL
      SELECT games.id, identities.hops + 1 FROM identities JOIN games ON games.merged_into = identities.id
      WHERE identities.hops < ${MAX_MERGE_HOPS}
    ), direct AS MATERIALIZED (
      SELECT edge.* FROM identities
      JOIN game_external_ids AS mapping ON mapping.game_id = identities.id
      CROSS JOIN product_relationships AS edge INDEXED BY product_relationships_base
        ON edge.store = mapping.provider AND edge.object_id = mapping.external_id AND edge.object_kind = 'base_game'
      -- A DLC or edition needs one store parent. Competing store IDs stay ambiguous
      -- even when the catalog maps both to the same GDA game.
      WHERE edge.relation = 'contains' OR NOT EXISTS (
        SELECT 1 FROM product_relationships AS other
        WHERE other.store = edge.store AND other.subject_namespace = edge.subject_namespace
          AND other.subject_id = edge.subject_id AND other.relation = edge.relation
          AND other.object_id <> edge.object_id
      )
    ), containers AS (
      SELECT DISTINCT store, subject_namespace, subject_id FROM direct WHERE relation = 'contains'
    ), edges AS (
      SELECT * FROM direct WHERE relation <> 'contains'
      UNION ALL
      SELECT edge.* FROM containers CROSS JOIN product_relationships AS edge
        USING (store, subject_namespace, subject_id) WHERE edge.relation = 'contains'
    )
    SELECT canonical.id AS game_id, edges.* FROM canonical LEFT JOIN edges ON true
    ORDER BY edges.store, edges.subject_namespace, edges.subject_id, edges.relation, edges.object_id
  `).bind(id).all<{ game_id: string } & (EdgeRow | { store: null })>();
  const game = results[0];
  if (!game) return null;
  return {
    game_id: game.game_id,
    relationships: results.flatMap((row) => row.store === null ? [] : [relationshipView(row)]),
  };
}
