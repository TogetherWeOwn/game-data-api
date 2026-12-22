import type { Offer } from "../prices/types";
import { resolveCatalogMatches, storePlatform } from "../stores/catalog-map";
import { isFirstOfPack, laterParts } from "../stores/title-variants";
import { publishCatalogLinks } from "./listing-links";
import { normalizeExternalId, searchName, titleSlug, type StoreLinkedProvider } from "./model";

export interface StoreProduct {
  productId: string;
  title?: string;
  slug?: string;
  parentSlug?: string;
  edition?: string;
}

export function storeProductsFromOffers(offers: readonly Offer[]): StoreProduct[] {
  return offers.flatMap((offer) => {
    const meta = offer.meta;
    if (meta?.kind === undefined) return [];
    if (meta.kind !== "game" && meta.kind !== "edition") return [{ productId: offer.productId }];
    return [
      {
        productId: offer.productId,
        title: meta.title,
        slug: meta.slug,
        parentSlug: meta.parentSlug,
        edition: meta.edition,
      },
    ];
  });
}

export interface LinkOutcome {
  linked: number;
  written: number;
  unmatched: number;
  unlinked: number;
}

const CHUNK = 400;

interface SlugGame {
  slug: string;
  game_id: string;
  search_name: string;
  same_name: number;
}

function candidates(product: StoreProduct): { slug: string; name: string | null }[] {
  const out: { slug: string; name: string | null }[] = [];
  const name = product.title ? searchName(product.title) : null;
  if (name !== null) {
    if (product.slug) out.push({ slug: titleSlug(product.slug), name });
    if (product.title) out.push({ slug: titleSlug(product.title), name });
  }
  if (product.parentSlug) out.push({ slug: titleSlug(product.parentSlug), name: null });
  return out.filter((candidate) => candidate.slug !== "");
}

export function matchProduct(
  product: StoreProduct,
  bySlug: ReadonlyMap<string, SlugGame>,
): string | null {
  const isGame = (name: string) => bySlug.get(titleSlug(name))?.search_name === name;
  for (const candidate of candidates(product)) {
    const game = bySlug.get(candidate.slug);
    if (game === undefined) continue;
    if (game.same_name > 1) continue;
    const matched =
      candidate.name === null
        ? !isFirstOfPack(game.search_name, product.title ?? "", isGame)
        : game.search_name === candidate.name;
    if (matched) return game.game_id;
  }
  return null;
}

export async function linkStoreProducts(
  db: D1Database,
  provider: StoreLinkedProvider,
  products: readonly StoreProduct[],
  at: number = Date.now(),
): Promise<LinkOutcome> {
  const outcome: LinkOutcome = { linked: 0, written: 0, unmatched: 0, unlinked: 0 };
  for (let start = 0; start < products.length; start += CHUNK) {
    const chunk = products
      .slice(start, start + CHUNK)
      .filter((product) => normalizeExternalId(provider, product.productId) !== null);
    if (chunk.length === 0) continue;
    const slugs = [
      ...new Set(
        chunk.flatMap((product) => [
          ...candidates(product).map((candidate) => candidate.slug),
          ...laterParts(product.title ?? "").map(titleSlug),
        ]),
      ),
    ];
    const games = await db
      .prepare(`
      SELECT s.slug, s.game_id, g.search_name,
        (SELECT COUNT(*) FROM games AS other WHERE other.search_name = g.search_name AND other.merged_into IS NULL) AS same_name
      FROM game_slugs AS s JOIN games AS g ON g.id = s.game_id
      WHERE s.slug IN (SELECT value FROM json_each(?))
    `)
      .bind(JSON.stringify(slugs))
      .all<SlugGame>();
    const bySlug = new Map(games.results.map((row) => [row.slug, row]));

    const bySlugGame = new Map(
      chunk.map((product) => [
        product.productId,
        matchProduct({ ...product, parentSlug: undefined }, bySlug),
      ]),
    );
    const byTitle = await resolveCatalogMatches(
      db,
      chunk.flatMap((product) =>
        bySlugGame.get(product.productId) === null && product.title
          ? [
              {
                productId: product.productId,
                title: product.title,
                edition: product.edition,
                exactTitle: true,
              },
            ]
          : [],
      ),
      storePlatform(provider),
    );
    // An edition with an entry of its own is not its parent.
    for (const product of chunk) {
      const own = byTitle.mapped.get(product.productId)?.method;
      if (own !== undefined && own !== "edition_base" && own !== "platform") continue;
      const parent = bySlugGame.get(product.productId) ?? matchProduct(product, bySlug);
      if (parent === null) continue;
      bySlugGame.set(product.productId, parent);
      byTitle.ambiguous.delete(product.productId);
    }
    const ids = [...bySlugGame.keys()];
    for (const [productId, gameId] of bySlugGame) {
      if (gameId !== null) byTitle.mapped.set(productId, { gameId, method: "title" });
    }
    const result = await publishCatalogLinks(db, provider, ids, byTitle, () => at);
    outcome.linked += result.linked;
    outcome.written += result.written;
    outcome.unmatched += result.unmatched;
    outcome.unlinked += result.unlinked;
  }
  return outcome;
}
