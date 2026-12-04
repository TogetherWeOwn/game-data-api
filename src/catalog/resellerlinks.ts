import { resolveCatalogMatches, storePlatform, type CatalogHint } from "../stores/catalog-map";
import { publishCatalogLinks } from "./listing-links";
import { normalizeExternalId, type ResellerLinkedProvider } from "./model";
import type { LinkOutcome } from "./storelinks";

const CHUNK = 400;

/**
 * Links reseller products (GMG, 2Game) to catalog games from the hints the store gives: the Steam
 * app id it lists, else a title (resolveCatalogMatches decides, and leaves anything ambiguous
 * unmapped, on the review list). Only products with a hint are judged: one that resolves to nothing (including a hint
 * with no evidence, such as an add-on) loses a link an earlier run inferred, while a product
 * without a hint keeps whatever it has. Unchanged evidence advances freshness only.
 *
 * `judgedAt` is when the evidence was observed, for all products or per product (a stored slug's
 * own observation time). Every judgment advances the product's marker, so a delayed older
 * read cannot undo even a newer observation that kept the same link or no link.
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
    const result = await publishCatalogLinks(db, provider, chunk, resolution, at);
    outcome.linked += result.linked;
    outcome.written += result.written;
    outcome.unmatched += result.unmatched;
    outcome.unlinked += result.unlinked;
  }
  return outcome;
}
