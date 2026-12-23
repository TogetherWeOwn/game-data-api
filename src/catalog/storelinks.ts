import type { Offer } from "../prices/types";
import { gamesNamed, resolveCatalogMatches, storePlatform } from "../stores/catalog-map";
import { contents, partNames, shareOf } from "../stores/title-variants";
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
  for (const candidate of candidates(product)) {
    const game = bySlug.get(candidate.slug);
    if (game === undefined) continue;
    if (game.same_name > 1) continue;
    if (candidate.name === null || game.search_name === candidate.name) return game.game_id;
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
    const slugs = [
      ...new Set(
        chunk.flatMap((product) => candidates(product).map((candidate) => candidate.slug)),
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

    const names = new Map(games.results.map((row) => [row.game_id, row.search_name]));
    const sold = new Map(
      ids.map((id) => [id, rows.get(id)!.map((row) => contents(row.title ?? "", row.edition))]),
    );
    const named = await gamesNamed(db, [...sold.values()].flat().flatMap(partNames));
    const bySlugGame = new Map<string, string>();
    const link = (productId: string, id: string | null) => {
      if (id === null) return;
      const game = { id, name: names.get(id)! };
      if (sold.get(productId)!.some((listing) => shareOf(listing, game, named) === "part")) return;
      bySlugGame.set(productId, id);
    };
    const only = (games: (string | null)[]) => (new Set(games).size === 1 ? games[0] : null);
    // Titles that do not all name one game are compared below.
    for (const id of ids) {
      const own = rows.get(id)!;
      link(id, only(own.map((row) => matchProduct({ ...row, parentSlug: undefined }, bySlug))));
    }
    const byTitle = await resolveCatalogMatches(
      db,
      chunk.flatMap((product) =>
        !bySlugGame.has(product.productId) && product.title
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
    for (const id of ids) {
      const method = byTitle.mapped.get(id)?.method;
      if (method !== undefined && method !== "edition_base" && method !== "platform") continue;
      if (bySlugGame.has(id)) continue;
      const own = rows.get(id)!;
      const parent = only(
        own.flatMap((row) => matchProduct({ ...row, title: undefined }, bySlug) ?? []),
      );
      // Titles that name other games leave the choice to a review.
      const offered = own.length > 1 ? byTitle.ambiguous.get(id)?.candidates : undefined;
      if (offered === undefined || offered.includes(parent ?? "")) link(id, parent);
    }
    for (const [productId, gameId] of bySlugGame) {
      byTitle.mapped.set(productId, { gameId, method: "title" });
      byTitle.ambiguous.delete(productId);
    }
    const result = await publishCatalogLinks(db, provider, ids, byTitle, () => at);
    outcome.linked += result.linked;
    outcome.written += result.written;
    outcome.unmatched += result.unmatched;
    outcome.unlinked += result.unlinked;
  }
  return outcome;
}
