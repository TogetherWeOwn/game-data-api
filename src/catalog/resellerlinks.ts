import { resolveCatalogGames, type CatalogHint } from "../stores/catalog-map";
import { normalizeExternalId, type ResellerLinkedProvider } from "./model";
import type { LinkOutcome } from "./storelinks";

const CHUNK = 400;

/**
 * Links reseller products (GMG, 2Game) to catalog games from the hints the store gives: the Steam
 * app id it lists, else a title (resolveCatalogGames decides, and leaves anything ambiguous
 * unmapped). Only products with hints are judged: one that resolves to nothing loses a link an
 * earlier run inferred, while a product without hints keeps whatever it has. An unchanged result
 * writes no rows.
 */
export async function linkResellerProducts(
  db: D1Database,
  provider: ResellerLinkedProvider,
  hints: readonly CatalogHint[],
): Promise<LinkOutcome> {
  const outcome: LinkOutcome = { linked: 0, written: 0, unmatched: 0, unlinked: 0 };
  const valid = hints.filter((hint) => normalizeExternalId(provider, hint.productId) === hint.productId);
  const ids = [...new Set(valid.map((hint) => hint.productId))];
  for (let start = 0; start < ids.length; start += CHUNK) {
    const chunk = ids.slice(start, start + CHUNK);
    const inChunk = new Set(chunk);
    const mapped = await resolveCatalogGames(db, valid.filter((hint) => inChunk.has(hint.productId)));
    const existing = await db
      .prepare("SELECT external_id, game_id FROM game_external_ids WHERE provider = ?1 AND external_id IN (SELECT value FROM json_each(?2))")
      .bind(provider, JSON.stringify(chunk))
      .all<{ external_id: string; game_id: string }>();
    const current = new Map(existing.results.map((row) => [row.external_id, row.game_id]));
    const writes: { external_id: string; game_id: string }[] = [];
    const unlinks: string[] = [];
    for (const productId of chunk) {
      const gameId = mapped.get(productId);
      if (gameId === undefined) {
        outcome.unmatched += 1;
        if (current.has(productId)) unlinks.push(productId);
        continue;
      }
      outcome.linked += 1;
      if (current.get(productId) !== gameId) writes.push({ external_id: productId, game_id: gameId });
    }
    if (writes.length > 0) {
      await db
        .prepare(
          `INSERT INTO game_external_ids (provider, external_id, game_id, store_game_id)
           SELECT ?1, value->>'external_id', value->>'game_id', NULL FROM json_each(?2) WHERE true
           ON CONFLICT(provider, external_id) DO UPDATE SET game_id = excluded.game_id`,
        )
        .bind(provider, JSON.stringify(writes))
        .run();
      outcome.written += writes.length;
    }
    if (unlinks.length > 0) {
      await db
        .prepare("DELETE FROM game_external_ids WHERE provider = ?1 AND external_id IN (SELECT value FROM json_each(?2))")
        .bind(provider, JSON.stringify(unlinks))
        .run();
      outcome.unlinked += unlinks.length;
    }
  }
  return outcome;
}
