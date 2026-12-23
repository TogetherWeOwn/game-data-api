import type { Offer } from "../prices/types";
import { resolveCatalogMatches, storePlatform } from "../stores/catalog-map";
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

const slugOf = (name: string | undefined) => titleSlug(name ?? "");

/** The game with the name of this product and the slug of its page or its title. */
export function matchProduct(
  product: StoreProduct,
  bySlug: ReadonlyMap<string, SlugGame>,
): string | null {
  for (const slug of [slugOf(product.slug), slugOf(product.title)]) {
    const game = bySlug.get(slug);
    if (game === undefined || game.same_name > 1) continue;
    if (game.search_name === searchName(product.title ?? "")) return game.game_id;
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
  const rows = Map.groupBy(
    products.filter((product) => normalizeExternalId(provider, product.productId) !== null),
    (product) => product.productId,
  );
  const listed = [...rows.keys()];
  for (let start = 0; start < listed.length; start += CHUNK) {
    const ids = listed.slice(start, start + CHUNK);
    const chunk = ids.flatMap((id) => rows.get(id)!);
    const slugs = new Set(
      chunk.flatMap(({ title, slug, parentSlug }) =>
        [title && slug, title, parentSlug].map(slugOf).filter((own) => own !== ""),
      ),
    );
    const games = await db
      .prepare(`
      SELECT s.slug, s.game_id, g.search_name,
        (SELECT COUNT(*) FROM games AS other WHERE other.search_name = g.search_name AND other.merged_into IS NULL) AS same_name
      FROM game_slugs AS s JOIN games AS g ON g.id = s.game_id
      WHERE s.slug IN (SELECT value FROM json_each(?))
    `)
      .bind(JSON.stringify([...slugs]))
      .all<SlugGame>();
    const bySlug = new Map(games.results.map((row) => [row.slug, row]));
    const gameOf = (slug: string | undefined) => bySlug.get(slugOf(slug));

    const bySlugGame = new Map<string, string>();
    for (const id of ids) {
      const own = rows.get(id)!;
      const [game, ...others] = new Set(own.map((row) => matchProduct(row, bySlug)));
      if (game === null || others.length > 0) continue;
      // Next to a parent that is another game, only the slug of the product's own page proves the title.
      const proven = own.every(({ slug, parentSlug }) => {
        const parent = gameOf(parentSlug)?.game_id ?? game;
        return parent === game || gameOf(slug)?.game_id === game;
      });
      if (proven) bySlugGame.set(id, game);
    }
    const byTitle = await resolveCatalogMatches(
      db,
      chunk.flatMap(({ productId, title, edition, parentSlug }) => {
        if (bySlugGame.has(productId)) return [];
        const parent = gameOf(parentSlug);
        return {
          productId,
          title,
          edition,
          exactTitle: true,
          parent: parent && { gameId: parent.game_id, unique: parent.same_name <= 1 },
        };
      }),
      storePlatform(provider),
    );
    for (const [productId, gameId] of bySlugGame)
      byTitle.mapped.set(productId, { gameId, method: "title" });
    const result = await publishCatalogLinks(db, provider, ids, byTitle, () => at);
    outcome.linked += result.linked;
    outcome.written += result.written;
    outcome.unmatched += result.unmatched;
    outcome.unlinked += result.unlinked;
  }
  return outcome;
}
