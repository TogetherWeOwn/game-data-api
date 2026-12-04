import { applyDecisions, listedStatement, resolveCatalogMatches, reviewStatements, storePlatform, type CatalogHint, type ListedReview } from "../stores/catalog-map";
import { normalizeExternalId, type ResellerLinkedProvider } from "./model";
import type { LinkOutcome } from "./storelinks";

const CHUNK = 400;

/** The product's link was last judged by this row's observation, not a newer one. */
const judgedHere = (externalId: string, judgedAt: string) => `EXISTS (SELECT 1 FROM reseller_link_judged AS judged
  WHERE judged.provider = ?1 AND judged.external_id = ${externalId} AND judged.judged_at = ${judgedAt})`;

/**
 * Links reseller products (GMG, 2Game) to catalog games from the hints the store gives: the Steam
 * app id it lists, else a title (resolveCatalogMatches decides, and leaves anything ambiguous
 * unmapped, on the review list). Only products with a hint are judged: one that resolves to nothing (including a hint
 * with no evidence, such as an add-on) loses a link an earlier run inferred, while a product
 * without a hint keeps whatever it has. An unchanged result writes no rows.
 *
 * `judgedAt` is when the evidence was observed, for all products or per product (a stored slug's
 * own observation time). A change applies only if no newer observation already changed that
 * product's link (reseller_link_judged), so a delayed older read cannot undo a newer link or
 * unlink. The marker and the change commit together.
 */
export async function linkResellerProducts(
  db: D1Database,
  provider: ResellerLinkedProvider,
  hints: readonly CatalogHint[],
  judgedAt: number | ((productId: string) => number),
): Promise<LinkOutcome> {
  const at = typeof judgedAt === "number" ? () => judgedAt : judgedAt;
  const outcome: LinkOutcome = { linked: 0, written: 0, unmatched: 0, unlinked: 0 };
  const valid = hints.filter((hint) => normalizeExternalId(provider, hint.productId) === hint.productId);
  const ids = [...new Set(valid.map((hint) => hint.productId))];
  for (let start = 0; start < ids.length; start += CHUNK) {
    const chunk = ids.slice(start, start + CHUNK);
    const inChunk = new Set(chunk);
    const resolution = await resolveCatalogMatches(db, valid.filter((hint) => inChunk.has(hint.productId)), storePlatform(provider));
    await applyDecisions(db, provider, resolution);
    const { mapped, ambiguous } = resolution;
    const [existing, listed] = await db.batch<{ external_id: string; game_id: string } | ListedReview>([
      db
        .prepare("SELECT external_id, game_id FROM game_external_ids WHERE provider = ?1 AND external_id IN (SELECT value FROM json_each(?2))")
        .bind(provider, JSON.stringify(chunk)),
      listedStatement(db, provider, chunk),
    ]);
    const current = new Map((existing.results as { external_id: string; game_id: string }[]).map((row) => [row.external_id, row.game_id]));
    const writes: { external_id: string; game_id: string }[] = [];
    const unlinks: string[] = [];
    for (const productId of chunk) {
      const gameId = mapped.get(productId)?.gameId;
      if (gameId === undefined) {
        outcome.unmatched += 1;
        if (current.has(productId)) unlinks.push(productId);
        continue;
      }
      outcome.linked += 1;
      if (current.get(productId) !== gameId) writes.push({ external_id: productId, game_id: gameId });
    }
    // Ambiguous products join the review list whether or not any link changes.
    const review = reviewStatements(db, provider, chunk, ambiguous, at, listed.results as ListedReview[]);
    if (writes.length === 0 && unlinks.length === 0) {
      if (review.length > 0) await db.batch(review);
      continue;
    }
    const changed = [...writes.map((write) => write.external_id), ...unlinks].map((id) => ({ id, at: at(id) }));
    const [, written, unlinked] = await db.batch([
      db
        .prepare(
          `INSERT INTO reseller_link_judged (provider, external_id, judged_at)
           SELECT ?1, value->>'id', value->>'at' FROM json_each(?2) WHERE true
           ON CONFLICT (provider, external_id) DO UPDATE SET judged_at = excluded.judged_at
           WHERE excluded.judged_at >= reseller_link_judged.judged_at`,
        )
        .bind(provider, JSON.stringify(changed)),
      db
        .prepare(
          `INSERT INTO game_external_ids (provider, external_id, game_id, store_game_id)
           SELECT ?1, value->>'external_id', value->>'game_id', NULL FROM json_each(?2)
           WHERE ${judgedHere("value->>'external_id'", "value->>'at'")}
           ON CONFLICT(provider, external_id) DO UPDATE SET game_id = excluded.game_id`,
        )
        .bind(provider, JSON.stringify(writes.map((write) => ({ ...write, at: at(write.external_id) })))),
      db
        .prepare(
          `DELETE FROM game_external_ids
           WHERE provider = ?1 AND external_id IN (SELECT value->>'id' FROM json_each(?2) AS gone
             WHERE ${judgedHere("gone.value->>'id'", "gone.value->>'at'")})`,
        )
        .bind(provider, JSON.stringify(unlinks.map((id) => ({ id, at: at(id) })))),
      ...review,
    ]);
    outcome.written += written.meta.changes;
    outcome.unlinked += unlinked.meta.changes;
  }
  return outcome;
}
