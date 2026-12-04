import type { Offer } from "../prices/types";
import { resolveCatalogMatches, storePlatform } from "../stores/catalog-map";
import { publishCatalogLinks } from "./listing-links";
import { normalizeExternalId, searchName, titleSlug, type StoreLinkedProvider } from "./model";

/**
 * Links store products that IGDB has no ids for (Humble, Fanatical) to catalog games, from the
 * store's own listing. A product links only on an exact match:
 * - its title's slug (or the store's own slug) is a catalog slug whose game has the same
 *   normalised name, or
 * - the store names its base game (`parentSlug`, an edition's parent) and that slug is a
 *   catalog slug whose game's name no other live game shares.
 * A name shared by two live catalog games links nothing by name. A product neither matches is
 * judged by its title alone (resolveCatalogMatches, names only): cleaned of marks and store tags,
 * then without its edition, and a name several games share by the one on the store's platform;
 * what stays ambiguous goes on the review list. Anything else stays unlinked rather than guessed. Links point at the slug's own game; catalog reads follow merges, so a
 * merge or unmerge needs no rewrite. Unchanged evidence advances freshness only.
 */
export interface StoreProduct {
  productId: string;
  title?: string;
  slug?: string;
  parentSlug?: string;
  /** The store's edition name, for an edition. */
  edition?: string;
}

/**
 * The games and editions among a listing's offers, with the catalog hints the store gave. DLC, bundles and
 * software are not linked: a cross-store game id must name the game itself (an edition names its
 * game).
 */
export function storeProductsFromOffers(offers: readonly Offer[]): StoreProduct[] {
  return offers.flatMap((offer) => {
    const meta = offer.meta as (Offer["meta"] & { parentSlug?: string }) | undefined;
    if (meta?.kind === undefined) return [];
    if (meta.kind !== "game" && meta.kind !== "edition") return [{ productId: offer.productId }];
    return [{ productId: offer.productId, title: meta.title, slug: meta.slug, parentSlug: meta.parentSlug, edition: meta.edition }];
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
  /** Live (unmerged) catalog games with this search name. */
  same_name: number;
}

function candidates(product: StoreProduct): { slug: string; name: string | null }[] {
  const out: { slug: string; name: string | null }[] = [];
  const name = product.title ? searchName(product.title) : null;
  if (product.parentSlug) out.push({ slug: titleSlug(product.parentSlug), name: null });
  if (name !== null) {
    // The store's own slug first: it already tells "prey-2017" from "prey".
    if (product.slug) out.push({ slug: titleSlug(product.slug), name });
    if (product.title) out.push({ slug: titleSlug(product.title), name });
  }
  return out.filter((candidate) => candidate.slug !== "");
}

/** The catalog game a product matches, or null. Pure, for tests. */
export function matchProduct(product: StoreProduct, bySlug: ReadonlyMap<string, SlugGame>): string | null {
  for (const candidate of candidates(product)) {
    const game = bySlug.get(candidate.slug);
    if (game === undefined) continue;
    // A shared name makes a slug ambiguous for parents too: "prey" may be the 2006 game while the
    // store's edition belongs to the 2017 one.
    if (game.same_name > 1) continue;
    if (candidate.name === null || game.search_name === candidate.name) return game.game_id;
  }
  return null;
}

export async function linkStoreProducts(
  db: D1Database,
  provider: StoreLinkedProvider,
  products: readonly StoreProduct[],
  /** When the listing these products came from was read. */
  at: number = Date.now(),
): Promise<LinkOutcome> {
  const outcome: LinkOutcome = { linked: 0, written: 0, unmatched: 0, unlinked: 0 };
  for (let start = 0; start < products.length; start += CHUNK) {
    const chunk = products.slice(start, start + CHUNK).filter((product) => normalizeExternalId(provider, product.productId) !== null);
    if (chunk.length === 0) continue;
    const slugs = [...new Set(chunk.flatMap((product) => candidates(product).map((candidate) => candidate.slug)))];
    const games = await db.prepare(`
      SELECT s.slug, s.game_id, g.search_name,
        (SELECT COUNT(*) FROM games AS other WHERE other.search_name = g.search_name AND other.merged_into IS NULL) AS same_name
      FROM game_slugs AS s JOIN games AS g ON g.id = s.game_id
      WHERE s.slug IN (SELECT value FROM json_each(?))
    `).bind(JSON.stringify(slugs)).all<SlugGame>();
    const bySlug = new Map(games.results.map((row) => [row.slug, row]));

    const bySlugGame = new Map(chunk.map((product) => [product.productId, matchProduct(product, bySlug)]));
    const byTitle = await resolveCatalogMatches(
      db,
      chunk.flatMap((product) => bySlugGame.get(product.productId) === null && product.title
        ? [{ productId: product.productId, title: product.title, edition: product.edition, exactTitle: true }]
        : []),
      storePlatform(provider),
    );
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
