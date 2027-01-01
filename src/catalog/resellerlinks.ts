import { resolveCatalogMatches, storePlatform, type CatalogHint } from "../stores/catalog-map";
import { publishCatalogLinks, type LinkEvidence } from "./listing-links";
import { normalizeExternalId, type ResellerLinkedProvider } from "./model";
import type { LinkOutcome } from "./storelinks";

const CHUNK = 400;

export async function linkResellerProducts(
  db: D1Database,
  provider: ResellerLinkedProvider,
  hints: readonly CatalogHint[],
  judgedAt: number | ((productId: string) => number),
  evidence?: LinkEvidence,
): Promise<LinkOutcome> {
  const at = typeof judgedAt === "number" ? () => judgedAt : judgedAt;
  const outcome: LinkOutcome = { linked: 0, written: 0, unmatched: 0, unlinked: 0 };
  const valid = hints.filter(
    (hint) => normalizeExternalId(provider, hint.productId) === hint.productId,
  );
  const ids = [...new Set(valid.map((hint) => hint.productId))];
  for (let start = 0; start < ids.length; start += CHUNK) {
    const chunk = ids.slice(start, start + CHUNK);
    const inChunk = new Set(chunk);
    const result = await publishCatalogLinks(
      db,
      provider,
      chunk,
      () =>
        resolveCatalogMatches(
          db,
          valid.filter((hint) => inChunk.has(hint.productId)),
          storePlatform(provider),
        ),
      at,
      evidence,
    );
    outcome.linked += result.linked;
    outcome.written += result.written;
    outcome.unmatched += result.unmatched;
    outcome.unlinked += result.unlinked;
  }
  return outcome;
}
