import type { Offer, PageHint, ParentHint } from "../prices/types";
import { resolveCatalogMatches, storePlatform, unslugged } from "../stores/catalog-map";
import { ownSlugKeys, renumbered, slugKey, slugKeys, slugReadings } from "../stores/title-variants";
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
    return [meta, ...(meta.otherTitles ?? [])].map(({ title, edition }) => ({
      productId: offer.productId,
      title,
      slug: meta.slug,
      parentSlug: meta.parentSlug,
      edition,
    }));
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

type Range = [from: string, to: string];
const LAST = "\u{10ffff}";
/** D1 takes 2 MB in one value, and the longest range has about 160 bytes. */
const RANGES = 10_000;

/** The index ranges of the names that have this start up to a letter with a mark, which its slug has without it. Few names have one, so a range takes every such letter. */
function markedRanges(start: string): Range[] {
  return [...start].flatMap((letter, n) =>
    /[a-z]/.test(letter) ? [[`${start.slice(0, n)}à`, `${start.slice(0, n)}ɐ`]] : [],
  );
}

/** The index ranges of the names that can make this slug, by its first word and two letters of the next. */
function nameRanges(slug: string): Range[] {
  const [first, second, third] = slug.split("-");
  if (second === undefined)
    return [[first, `${first} `], [`${first}!`, `${first}0`], ...markedRanges(first)];
  // A store writes "Briar's Saga" and "Don't Blink" as "briars-saga" and "dont-blink".
  const words = ["$&", "'$&", "’$&"].map((end) => first.replace(/(?<=..)[st]$/, end));
  const seconds = new Set(
    renumbered(`${first} ${second}`).map((name) => name.slice(first.length + 1)),
  );
  const next = [...seconds].flatMap((word) => GAPS.map((gap) => gap + word.slice(0, 2)));
  if (second === "and" && third) next.push(...["&", " & "].map((and) => and + third.slice(0, 2)));
  return [...new Set(words)]
    .flatMap((word) => next.map((end) => word + end))
    .flatMap((start) => [[start, start + LAST], ...markedRanges(start)]);
}

interface NamedGame {
  id: string;
  /** The slug is the game's own, not one with its number written the other way. */
  own: boolean;
}

/** The games whose name makes one of these slugs, "Moss" before "Moss+". Only games from Steam and GOG have theirs in `game_slugs`. */
async function gamesBySlugKey(db: D1Database, slugs: string[]): Promise<Map<string, NamedGame[]>> {
  if (slugs.length === 0) return new Map();
  const ranges = [...new Map(slugs.flatMap(nameRanges))];
  const query = db.prepare(`
    SELECT games.id, games.display_name AS name FROM json_each(?) AS range
    CROSS JOIN games INDEXED BY games_search_name_all
      ON games.search_name >= range.value->>0 AND games.search_name < range.value->>1
  `);
  const parts = Array.from({ length: Math.ceil(ranges.length / RANGES) }, (_, n) =>
    query.bind(JSON.stringify(ranges.slice(n * RANGES, (n + 1) * RANGES))),
  );
  const found = (await db.batch<{ id: string; name: string }>(parts)).flatMap(
    (part) => part.results,
  );
  const named = Map.groupBy(
    found.flatMap((game) => [...slugKeys(game.name)].map((key) => ({ ...game, key }))),
    ({ key }) => key,
  );
  return new Map(
    [...named].map(([key, games]) => {
      const whole = games.filter(({ name }) => unslugged(name) === "");
      const closest = whole.length > 0 ? whole : games;
      return [key, closest.map(({ id, name }) => ({ id, own: ownSlugKeys(name).has(key) }))];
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
        [title, ...slugReadings(slug), ...slugReadings(parentSlug)]
          .map(slugOf)
          .filter((own) => own !== ""),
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
    // Without a parent, a page with the slug of the title says no more than the title.
    const saysMore = ({ title, slug, parentSlug }: StoreProduct) =>
      parentSlug !== undefined || !slugKeys(title ?? "").has(slugKey(slug ?? ""));
    const byName = await gamesBySlugKey(
      db,
      chunk
        .flatMap((row) => [saysMore(row) ? row.slug : undefined, row.parentSlug])
        .flatMap((slug) => slugReadings(slug))
        .filter((slug) => gameOf(slug) === undefined),
    );
    /** The games that a slug names in its first reading that names any. */
    const pageOf = (slug: string | undefined): PageHint | undefined => {
      for (const [n, reading] of slugReadings(slug).entries()) {
        const game = gameOf(reading);
        const games = game
          ? [{ id: game.game_id, own: game.slug === reading }]
          : byName.get(slugKey(reading));
        if (games === undefined) continue;
        const ownIds = games.filter(({ own }) => own).map(({ id }) => id);
        return {
          slug: reading,
          gameIds: games.map(({ id }) => id),
          ownIds: n === 0 ? ownIds : undefined,
        };
      }
      return undefined;
    };
    const parentOf = ({ parentSlug }: StoreProduct): ParentHint | undefined => {
      const page = pageOf(parentSlug);
      const game = gameOf(parentSlug);
      return page && { gameIds: page.gameIds, linkable: game !== undefined && game.same_name <= 1 };
    };

    const bySlugGame = new Map<string, string>();
    for (const id of ids) {
      const own = rows.get(id)!;
      const [game, ...others] = new Set(own.map((row) => matchProduct(row, bySlug)));
      if (game === null || others.length > 0) continue;
      // A parent that is another game has to be weighed against the page.
      if (own.every((row) => parentOf(row)?.gameIds.includes(game) ?? true))
        bySlugGame.set(id, game);
    }
    const hints = chunk.flatMap((row) => {
      const { productId, title, edition } = row;
      if (bySlugGame.has(productId)) return [];
      return {
        productId,
        title,
        edition,
        exactTitle: true,
        page: pageOf(row.slug),
        parent: parentOf(row),
      };
    });
    const resolve = async () => {
      const byTitle = await resolveCatalogMatches(db, hints, storePlatform(provider));
      for (const [productId, gameId] of bySlugGame)
        byTitle.mapped.set(productId, { gameId, method: "title" });
      return byTitle;
    };
    const result = await publishCatalogLinks(db, provider, ids, resolve, () => at);
    outcome.linked += result.linked;
    outcome.written += result.written;
    outcome.unmatched += result.unmatched;
    outcome.unlinked += result.unlinked;
  }
  return outcome;
}
