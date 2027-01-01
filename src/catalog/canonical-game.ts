import { MAX_MERGE_HOPS } from "../stores/catalog-map";

// Resolve the games row aliased as identity. UNION stops cycles. The seed counts toward the limit.
export const canonicalGameId = `CASE WHEN identity.merged_into IS NULL THEN identity.id ELSE (
      WITH RECURSIVE chain(id, merged_into) AS (
        SELECT identity.id, identity.merged_into
        UNION
        SELECT target.id, target.merged_into
        FROM chain CROSS JOIN games target ON target.id = chain.merged_into
        LIMIT ${MAX_MERGE_HOPS + 1}
      )
      SELECT id FROM chain WHERE merged_into IS NULL
    ) END`;
