import type { Offer, PageHint, ParentHint } from "../prices/types";
import { resolveCatalogMatches, storePlatform, unslugged } from "../stores/catalog-map";
import { slugKey } from "../stores/title-variants";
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

/** What can stand in a name where its slug has the first hyphen. A store writes "3D Chess" as "3-d-chess". */
const GAPS = ["", " ", "-", ": ", " - ", " & ", " + ", "'", "’"];

/** The index ranges of the names that can make this slug, by its first word and two letters of the next. */
function nameRanges(slug: string): [from: string, to: string][] {
  const [first, second] = slug.split("-");
  if (second === undefined)
    return [
      [first, `${first} `],
      [`${first}!`, `${first}0`],
    ];
  // A store writes "Briar's Saga" and "Don't Blink" as "briars-saga" and "dont-blink".
  const words = ["$&", "'$&", "’$&"].map((end) => first.replace(/(?<=..)[st]$/, end));
  return [...new Set(words)]
    .flatMap((word) => GAPS.map((gap) => word + gap + second.slice(0, 2)))
    .map((start) => [start, `${start}\u{10ffff}`]);
}

/** The games whose name makes one of these slugs, "Moss" before "Moss+". Only games from Steam and GOG have theirs in `game_slugs`. */
async function gamesBySlugKey(db: D1Database, slugs: string[]): Promise<Map<string, string[]>> {
  if (slugs.length === 0) return new Map();
  const { results } = await db
    .prepare(`
    SELECT games.id, games.display_name AS name FROM json_each(?) AS range
    CROSS JOIN games INDEXED BY games_search_name_all
      ON games.search_name >= range.value->>0 AND games.search_name < range.value->>1
  `)
    .bind(JSON.stringify([...new Map(slugs.flatMap(nameRanges))]))
    .all<{ id: string; name: string }>();
  const named = Map.groupBy(results, ({ name }) => slugKey(name));
  return new Map(
    [...named].map(([key, games]) => {
      const whole = games.filter(({ name }) => unslugged(name) === "");
      return [key, (whole.length > 0 ? whole : games).map(({ id }) => id)];
    }),
  );
}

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
    // A page with the slug of the title says no more than the title.
    const saysMore = ({ title, slug }: StoreProduct) =>
      slugKey(slug ?? "") !== slugKey(title ?? "");
    const byName = await gamesBySlugKey(
      db,
      chunk
        .flatMap((row) => [saysMore(row) ? row.slug : undefined, row.parentSlug])
        .map(slugOf)
        .filter((slug) => slug !== "" && !bySlug.has(slug)),
    );
    const pageOf = (row: StoreProduct): PageHint | undefined => {
      if (row.slug === undefined) return undefined;
      const game = gameOf(row.slug);
      const named = saysMore(row) ? byName.get(slugKey(row.slug)) : undefined;
      return { slug: row.slug, gameIds: game ? [game.game_id] : (named ?? []) };
    };
    const parentOf = ({ parentSlug }: StoreProduct): ParentHint | undefined => {
      const game = gameOf(parentSlug);
      if (game) return { gameIds: [game.game_id], linkable: game.same_name <= 1 };
      const gameIds = byName.get(slugKey(parentSlug ?? ""));
      return gameIds && { gameIds, linkable: false };
    };

    const bySlugGame = new Map<string, string>();
    for (const id of ids) {
      const own = rows.get(id)!;
      const [game, ...others] = new Set(own.map((row) => matchProduct(row, bySlug)));
      if (game === null || others.length > 0) continue;
      // Next to a parent that is another game, only the slug of the product's own page proves the title.
      const proven = own.every((row) => {
        const parents = parentOf(row)?.gameIds ?? [game];
        return parents.includes(game) || gameOf(row.slug)?.game_id === game;
      });
      if (proven) bySlugGame.set(id, game);
    }
    const byTitle = await resolveCatalogMatches(
      db,
      chunk.flatMap((row) => {
        const { productId, title, edition } = row;
        if (bySlugGame.has(productId)) return [];
        return {
          productId,
          title,
          edition,
          exactTitle: true,
          page: pageOf(row),
          parent: parentOf(row),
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
