import type { CatalogHint, OfferMeta, PageHint } from "../prices/types";
import { searchName, TITLE_SLUG_MAX, titleSlug } from "../catalog/model";
import {
  type Contents,
  contents,
  isPackWith,
  isSameTitle,
  isVersionOf,
  ownSlugKeys,
  partNames,
  plainNames,
  shareOf,
  slugKey,
  slugKeys,
  tidy,
  titleTiers,
  type VariantMethod,
} from "./title-variants";

export type { CatalogHint };

const BATCH = 500;
export const MAX_CANDIDATES = 8;
export const MAX_MERGE_HOPS = 32;

interface Row {
  key: string;
  game_id: string;
  name?: string;
}

async function rows(db: D1Database, sql: string, keys: string[]): Promise<Row[]> {
  const found: Row[] = [];
  for (let offset = 0; offset < keys.length; offset += BATCH) {
    const { results } = await db
      .prepare(sql)
      .bind(JSON.stringify(keys.slice(offset, offset + BATCH)))
      .all<Row>();
    found.push(...results);
  }
  return found;
}

// CROSS JOIN keeps the keys as the outer loop, so each key is one primary-key seek. Without table
// statistics, a plain JOIN let SQLite walk every row of the provider (the literal PK prefix) and
// rescan the keys for each: ~76M rows read per 500-key batch on staging.
const idSql = (provider: "steam" | "igdb") => `SELECT ids.external_id AS key, ids.game_id AS game_id
  FROM json_each(?) AS keys
  CROSS JOIN game_external_ids AS ids ON ids.provider = '${provider}' AND ids.external_id = keys.value`;
export const STEAM_SQL = idSql("steam");
export const IGDB_SQL = idSql("igdb");
export const NAME_SQL = `SELECT keys.value AS key, games.id AS game_id
  FROM json_each(?) AS keys
  JOIN games INDEXED BY games_search_name_all ON games.search_name = keys.value`;
export const SLUG_SQL = `SELECT keys.value AS key, games.id AS game_id, games.display_name AS name
  FROM json_each(?) AS keys
  JOIN games ON games.slug = keys.value`;
const TERMINAL_SQL = `WITH RECURSIVE chain(start, id, hops) AS (
    SELECT value, value, 0 FROM json_each(?)
    UNION ALL
    SELECT chain.start, games.merged_into, chain.hops + 1
      FROM chain JOIN games ON games.id = chain.id
      WHERE games.merged_into IS NOT NULL AND chain.hops < ${MAX_MERGE_HOPS}
  )
  SELECT chain.start AS key, chain.id AS game_id, games.display_name AS name, games.display_source AS source,
    games.display_metadata->>'$.platforms' AS platforms, games.display_metadata->>'$.first_release_date' AS released
  FROM chain JOIN games ON games.id = chain.id WHERE games.merged_into IS NULL`;
/** For games whose id is known already. */
const GAME_SQL = "SELECT value AS key, value AS game_id FROM json_each(?)";
const PC_STORE_SQL = `SELECT keys.value AS key, ids.game_id AS game_id
  FROM json_each(?) AS keys
  JOIN game_external_ids AS ids INDEXED BY game_external_ids_game ON ids.game_id = keys.value
  WHERE ids.provider IN ('steam', 'gog', 'epic')`;

export async function terminals(
  db: D1Database,
  gameIds: Iterable<string>,
): Promise<Map<string, string>> {
  const found = await rows(db, TERMINAL_SQL, [...new Set(gameIds)]);
  return new Map(found.map((row) => [row.key, row.game_id]));
}

interface CatalogGame {
  name: string;
  source: string;
  platforms: string[];
  year: number | null;
}

interface Matches {
  games: Map<string, Set<string>>;
  found: Map<string, Row>;
}

async function matches(
  db: D1Database,
  sql: string,
  keys: string[],
  known: Map<string, CatalogGame>,
  keep: (row: Row) => boolean = () => true,
): Promise<Matches> {
  const found = (await rows(db, sql, [...new Set(keys)])).filter(keep);
  const ends = (await rows(db, TERMINAL_SQL, [
    ...new Set(found.map((row) => row.game_id)),
  ])) as (Row & {
    name: string;
    source: string;
    platforms: string | null;
    released: number | null;
  })[];
  const canonical = new Map(ends.map((row) => [row.key, row.game_id]));
  for (const { game_id, name, source, platforms, released } of ends) {
    const year = released === null ? null : new Date(released * 1000).getUTCFullYear();
    known.set(game_id, { name, source, platforms: gamePlatforms(platforms), year });
  }
  const games = new Map<string, Set<string>>();
  for (const row of found) {
    const game = canonical.get(row.game_id);
    if (game === undefined) continue;
    games.set(row.key, (games.get(row.key) ?? new Set()).add(game));
  }
  return { games, found: new Map(found.map((row) => [row.key, row])) };
}

function catalogSlug(title: string): string | null {
  const slug = titleSlug(title);
  if (titleSlug(title, Infinity) !== slug) return null;
  return slug.startsWith("game-") ? `title-${slug}` : slug;
}

// A slug drops "+" and every letter outside a-z, so "Cave Story+" and "Cave Story" share one.
export function unslugged(name: string): string {
  const letters = name
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .toLowerCase();
  return (letters.match(/(?![a-z0-9])[+\p{L}\p{N}]/gu) ?? []).join("");
}

function only(games: Set<string>): string | undefined {
  return games.size === 1 ? [...games][0] : undefined;
}

function prefixed(prefix: string, found: Matches): Matches {
  return {
    games: new Map([...found.games].map(([key, games]) => [`${prefix}${key}`, games])),
    found: new Map([...found.found].map(([key, row]) => [`${prefix}${key}`, row])),
  };
}

export function titleHint(productId: string, meta: OfferMeta | undefined): CatalogHint | null {
  if (meta === undefined) return null;
  if ((meta.kind !== "game" && meta.kind !== "edition") || meta.title === undefined)
    return { productId };
  return { productId, title: meta.title, edition: meta.edition, exactTitle: true };
}

export type Platform = "pc" | "mac" | "switch";

const PLATFORM_NAMES: Record<Platform, readonly string[]> = {
  pc: ["PC (Microsoft Windows)"],
  mac: ["Mac"],
  switch: ["Nintendo Switch", "Nintendo Switch 2"],
};

export function storePlatform(store: string): Platform {
  if (store === "eshop") return "switch";
  return store === "macgamestore" ? "mac" : "pc";
}

export type MatchMethod = "id" | "title" | VariantMethod | "platform";

export interface Resolution {
  mapped: Map<string, { gameId: string; method: MatchMethod }>;
  /** `keep` is the game that an existing link may stay on. A new link still needs a review. */
  ambiguous: Map<string, { title: string; candidates: string[]; keep?: string }>;
}

export function gamePlatforms(raw: string | null): string[] {
  try {
    const platforms: unknown = JSON.parse(raw ?? "null");
    return Array.isArray(platforms)
      ? platforms.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
}

export function runsOnPlatform(
  platform: Platform,
  source: string,
  platforms: readonly string[],
): boolean | null {
  if (platform === "pc" && (source === "steam" || source === "gog")) return true;
  return platforms.length > 0 ? namesOn(platform, platforms).length > 0 : null;
}

/** The names that IGDB has for this platform, of those that a game runs on. */
export function namesOn(platform: Platform, platforms: readonly string[]): string[] {
  return platforms.filter((name) => PLATFORM_NAMES[platform].includes(name));
}

// A game only on these cannot be what a computer store sells today, unless it was released again.
// A game on current consoles can: the catalog often lists the PC version late.
const RETIRED = new Set([
  "Dreamcast",
  "Family Computer",
  "Game Boy",
  "Game Boy Advance",
  "Game Boy Color",
  "New Nintendo 3DS",
  "Nintendo 3DS",
  "Nintendo 64",
  "Nintendo DS",
  "Nintendo DSi",
  "Nintendo Entertainment System",
  "Nintendo GameCube",
  "PlayStation",
  "PlayStation 2",
  "PlayStation 3",
  "PlayStation Portable",
  "PlayStation Vita",
  "Sega CD",
  "Sega Game Gear",
  "Sega Master System/Mark III",
  "Sega Mega Drive/Genesis",
  "Sega Saturn",
  "Super Famicom",
  "Super Nintendo Entertainment System",
  "Wii",
  "Wii U",
  "Xbox",
  "Xbox 360",
]);

function onlyRetired({ platforms }: CatalogGame): boolean {
  return platforms.length > 0 && platforms.every((name) => RETIRED.has(name));
}

/** The games of that year, with the undated ones that may be of it too. */
function ofYear(games: string[], year: number, known: Map<string, CatalogGame>): string[] {
  const released = (id: string) => known.get(id)!.year;
  return games.some((id) => released(id) === year)
    ? games.filter((id) => released(id) === year || released(id) === null)
    : [];
}

export async function resolveCatalogGames(
  db: D1Database,
  hints: readonly CatalogHint[],
  platform: Platform = "pc",
): Promise<Map<string, string>> {
  const { mapped } = await resolveCatalogMatches(db, hints, platform);
  return new Map([...mapped].map(([productId, match]) => [productId, match.gameId]));
}

interface Product {
  ids: Set<string>;
  titles: Set<string>;
  /** The titles that may sell more than one game. */
  packs: Contents[];
  /** The page and the parent of each row. */
  sources: Pick<CatalogHint, "page" | "parent">[];
  exact: boolean;
  noPcOffer: boolean;
  edition?: string;
}

/**
 * For a console store, which gives no more than a title. Most games never came to a console, so the
 * title has to be the name of exactly one game there, and of none whose platforms are unknown.
 */
async function resolveConsoleTitles(
  db: D1Database,
  hints: readonly CatalogHint[],
  platform: Platform,
): Promise<Resolution> {
  const titles = new Map(
    hints.flatMap(({ productId, title, edition }) => {
      if (!title || !searchName(title)) return [];
      // Steam writes "Quillon™" and IGDB "Quillon". Each spelling can lead to another game.
      const spellings = titleTiers(title, edition)
        .filter(({ method, year }) => method !== "edition_base" && year === undefined)
        .flatMap(({ names }) => names);
      return [[productId, { title, names: [searchName(title), ...spellings] }] as const];
    }),
  );
  const known = new Map<string, CatalogGame>();
  const named = await matches(
    db,
    NAME_SQL,
    [...titles.values()].flatMap(({ names }) => names),
    known,
  );
  const resolution: Resolution = { mapped: new Map(), ambiguous: new Map() };
  for (const [productId, { title, names }] of titles) {
    const games = new Set(names.flatMap((name) => [...(named.games.get(name) ?? [])]));
    const candidates = [...games].flatMap((id) => {
      const { name, source, platforms } = known.get(id)!;
      const runs = runsOnPlatform(platform, source, platforms);
      return isSameTitle(title, name) && runs !== false ? [{ id, runs }] : [];
    });
    if (candidates.length === 1 && candidates[0].runs)
      resolution.mapped.set(productId, { gameId: candidates[0].id, method: "platform" });
    else if (candidates.length > 0)
      resolution.ambiguous.set(productId, {
        title,
        candidates: candidates.map(({ id }) => id).sort(),
      });
  }
  return resolution;
}

/** The games with the name of a title, or else with the closest similar name, or else with its slug. */
interface Lead {
  title: string;
  games: Set<string>;
  /** The title names an edition that has no entry of its own. */
  edition: boolean;
}

export async function resolveCatalogMatches(
  db: D1Database,
  hints: readonly CatalogHint[],
  platform: Platform = "pc",
): Promise<Resolution> {
  if (platform === "switch") return resolveConsoleTitles(db, hints, platform);
  const products = new Map<string, Product>();
  for (const hint of hints) {
    const product: Product = products.get(hint.productId) ?? {
      ids: new Set(),
      titles: new Set(),
      packs: [],
      sources: [],
      exact: false,
      noPcOffer: true,
    };
    if (hint.exactTitle) product.exact = true;
    if (!hint.noPcOffer) product.noPcOffer = false;
    if (hint.steamAppId) product.ids.add(`steam:${hint.steamAppId}`);
    if (hint.igdbId) product.ids.add(`igdb:${hint.igdbId}`);
    if (hint.title && searchName(hint.title)) {
      product.titles.add(hint.title);
      const sold = contents(hint.title, hint.edition);
      if (sold.bundle || sold.parts.length > 1) product.packs.push(sold);
    }
    if (hint.edition) product.edition = hint.edition;
    if (hint.page || hint.parent) product.sources.push({ page: hint.page, parent: hint.parent });
    products.set(hint.productId, product);
  }
  const all = [...products.values()];
  const wanted = (prefix: string) =>
    all.flatMap((product) =>
      [...product.ids].filter((id) => id.startsWith(prefix)).map((id) => id.slice(prefix.length)),
    );
  const known = new Map<string, CatalogGame>();
  const steam = prefixed("steam:", await matches(db, STEAM_SQL, wanted("steam:"), known));
  const igdb = prefixed("igdb:", await matches(db, IGDB_SQL, wanted("igdb:"), known));
  const ids: Matches = {
    games: new Map([...steam.games, ...igdb.games]),
    found: new Map([...steam.found, ...igdb.found]),
  };
  const foundIds = (product: Product) => [...product.ids].filter((id) => ids.found.has(id));
  const needTitles = all.filter(
    (product) => foundIds(product).length === 0 || product.packs.length > 0,
  );
  const titles = [...new Set(needTitles.flatMap((product) => [...product.titles]))];
  const byName = await matches(
    db,
    NAME_SQL,
    [
      ...titles.map((title) => searchName(title)),
      ...all.flatMap((product) => product.packs.flatMap(partNames)),
    ],
    known,
  );
  const sourceIds = all.flatMap(({ sources }) =>
    sources.flatMap(({ page, parent }) => [...(page?.gameIds ?? []), ...(parent?.gameIds ?? [])]),
  );
  const sourceGames = (await matches(db, GAME_SQL, sourceIds, known)).games;
  const gamesOfSource = (gameIds: string[] = []) =>
    gameIds.flatMap((id) => [...(sourceGames.get(id) ?? [])]);
  const nameOf = (id: string) => known.get(id)!.name;
  const share = (pack: Contents, id: string) =>
    shareOf(pack, { id, name: nameOf(id) }, byName.games);
  const inPack = (productId: string, game: string) =>
    products.get(productId)!.packs.some((pack) => share(pack, game) === "part");
  // Shorter slugs are whole, also IGDB's own ("belmonts" for "Belmont’s").
  const slugTitles = [
    ...new Set(
      needTitles.filter((product) => !product.exact).flatMap((product) => [...product.titles]),
    ),
  ];
  const bySlug = await matches(
    db,
    SLUG_SQL,
    slugTitles.flatMap((title) => catalogSlug(title) || []),
    known,
    (row) => row.key.length < TITLE_SLUG_MAX - 1 || catalogSlug(row.name ?? "") === row.key,
  );
  /** Exact titles are not read as slugs, even if another product of the batch has the same one. */
  const slugGames = (title: string, exact: boolean) =>
    (exact ? undefined : bySlug.games.get(catalogSlug(title) ?? "")) ?? new Set();
  const titleGames = (title: string, exact: boolean) => {
    if (exact) return [...(byName.games.get(searchName(title)) ?? [])];
    const slug = catalogSlug(title) ?? "";
    const name = bySlug.found.get(slug)?.name ?? "";
    // A store can write the pack "Quillon + Cinder Vale" with any other separator.
    const sameName =
      title === slug ||
      [name, name.replaceAll(" + ", " ")].some((own) => unslugged(own) === unslugged(title));
    return [
      ...(byName.games.get(searchName(title)) ?? []),
      ...(sameName ? slugGames(title, exact) : []),
    ];
  };

  const resolution: Resolution = { mapped: new Map(), ambiguous: new Map() };
  const unmatched: string[] = [];
  const several = new Map<string, Set<string>>();
  // The game of an id that is one part of a pack. Only the entry of that pack agrees with it.
  const partIds = new Map<string, string>();
  const leads = new Map<string, Lead[]>();
  const isIn = (id: string, games: Iterable<string>) =>
    [...games].some((game) => game === id || isPackWith(nameOf(id), nameOf(game)));
  const isVersionIn = (id: string, games: Iterable<string>) =>
    [...games].some((game) => isVersionOf(nameOf(id), nameOf(game)));
  /** Whether each title that leads to a game can mean this one. */
  const fitsTitles = (productId: string, id: string) =>
    leads.get(productId)!.every(({ games }) => isIn(id, games));
  /** Whether a title that joins several names can mean this game. */
  const fitsPack = (pack: Contents, id: string) => {
    const own = share(pack, id);
    if (own !== undefined) return own === "whole";
    const games = new Set(partNames(pack).flatMap((name) => [...(byName.games.get(name) ?? [])]));
    const named = [...games].filter((game) => share(pack, game) !== undefined);
    const parts = named.filter((game) => share(pack, game) === "part");
    if (parts.length > 0) return parts.every((part) => isIn(id, [part]));
    return named.length === 0 || isIn(id, named) || isVersionIn(id, named);
  };
  /** Whether a page or a parent can mean this game. One that names no game says nothing. */
  const isFor = (id: string, gameIds: string[] | undefined) => {
    const games = gamesOfSource(gameIds);
    return (
      games.length === 0 ||
      games.some((game) => [isVersionOf, isPackWith].some((fits) => fits(nameOf(id), nameOf(game))))
    );
  };
  /** Whether a title is exactly the name of this game alone, and the parent is no other game. The page does not outweigh that. */
  const isNamed = (productId: string, id: string, parentIds: string[] | undefined) => {
    const { titles, exact } = products.get(productId)!;
    return (
      gamesOfSource(parentIds).every((game) => game === id) &&
      [...titles].some((title) => only(new Set(titleGames(title, exact))) === id)
    );
  };
  /** Whether the page can be one of this game. "Moss" and "Moss+" share a slug. */
  const fitsPage = (id: string, page: PageHint | undefined) =>
    page === undefined || slugKeys(nameOf(id)).has(slugKey(page.slug)) || isFor(id, page.gameIds);
  /** Whether the page has this game's own slug, also by a former name. Only that outweighs an unrelated parent. A slug with a tag, an edition or another number just repeats the title. */
  const isOwnPage = (id: string, page: PageHint | undefined) =>
    page?.ownIds !== undefined &&
    (ownSlugKeys(nameOf(id)).has(slugKey(page.slug)) || gamesOfSource(page.ownIds).includes(id));
  const fitsParents = (productId: string, id: string) =>
    products.get(productId)!.sources.every(({ parent }) => isFor(id, parent?.gameIds));
  /** Whether everything that is known of a product besides the games of its titles can mean this game. */
  const fitsRest = (productId: string, id: string) => {
    const part = partIds.get(productId);
    return (
      (part === undefined || isIn(id, [part])) &&
      products.get(productId)!.packs.every((pack) => fitsPack(pack, id)) &&
      products
        .get(productId)!
        .sources.every(
          ({ page, parent }) =>
            (isFor(id, parent?.gameIds) || isOwnPage(id, page)) &&
            (fitsPage(id, page) || isNamed(productId, id, parent?.gameIds)),
        )
    );
  };
  const fits = (productId: string, id: string) =>
    fitsTitles(productId, id) && fitsRest(productId, id);
  /** Links the parent if every title can mean it. An edition can be one of the remaster that is its parent. */
  const takesParent = (productId: string) => {
    const parents = products.get(productId)!.sources.flatMap(({ parent }) => parent ?? []);
    const parent = only(new Set(parents.flatMap(({ gameIds }) => gamesOfSource(gameIds))));
    if (parent === undefined || !parents.every(({ linkable }) => linkable)) return false;
    if (!fitsRest(productId, parent)) return false;
    const fitting = leads
      .get(productId)!
      .every(({ games, edition }) => games.has(parent) || (edition && isVersionIn(parent, games)));
    if (fitting)
      resolution.mapped.set(productId, { gameId: parents[0].gameIds[0], method: "title" });
    return fitting;
  };
  /** Without a method, the title does not prove the game and the platform has to. */
  const settle = (productId: string, found: Set<string>, method?: MatchMethod) => {
    const game = only(found);
    if (method && game && fits(productId, game) && !onlyRetired(known.get(game)!))
      resolution.mapped.set(productId, { gameId: game, method });
    else several.set(productId, found);
  };
  for (const [productId, product] of products) {
    const knownIds = foundIds(product);
    if (knownIds.some((id) => !ids.games.has(id))) continue;
    if (knownIds.length > 0) {
      const game = only(new Set(knownIds.flatMap((id) => [...(ids.games.get(id) ?? [])])));
      if (game === undefined) continue;
      if (!inPack(productId, game)) {
        resolution.mapped.set(productId, { gameId: game, method: "id" });
        continue;
      }
      partIds.set(productId, game);
    }
    const own = [...product.titles].map((title) => ({
      title,
      games: new Set(titleGames(title, product.exact)),
      edition: false,
    }));
    if (own.length > 0 && own.every(({ games }) => games.size > 0)) {
      leads.set(productId, own);
      settle(productId, new Set(own.flatMap(({ games }) => [...games])), "title");
    } else unmatched.push(productId);
  }

  const tiers = new Map(
    unmatched.map((productId) => {
      const { titles, edition } = products.get(productId)!;
      return [
        productId,
        [...titles].map((title) => titleTiers(title, edition).map((tier) => ({ ...tier, title }))),
      ];
    }),
  );
  const byTier = await matches(
    db,
    NAME_SQL,
    [...tiers.values()].flat(2).flatMap((tier) => tier.names),
    known,
  );
  for (const [productId, lists] of tiers) {
    const { edition, exact, titles } = products.get(productId)!;
    const gamesOf = (name: string) => [...(byTier.games.get(name) ?? [])];
    // The closest games of each title. "Veilbound: Ultimate Edition" leads to its own entry first.
    const byTitle = lists.map(
      (list) =>
        list.map(({ names }) => names.flatMap(gamesOf)).find((games) => games.length > 0) ?? [],
    );
    leads.set(
      productId,
      lists.flatMap((list, n) => {
        const title = [...titles][n];
        const own = titleGames(title, exact);
        if (own.length > 0) return { title, games: new Set(own), edition: false };
        const tier = list.find(({ names }) => names.some((name) => gamesOf(name).length > 0));
        if (tier === undefined) {
          const games = slugGames(title, exact);
          return games.size > 0 ? { title, games, edition: false } : [];
        }
        const dated = tier.year === undefined ? [] : ofYear(byTitle[n], tier.year, known);
        const games = new Set(dated.length > 0 ? dated : byTitle[n]);
        return { title, games, edition: tier.method === "edition_base" };
      }),
    );
    if (takesParent(productId)) continue;
    const exactGames = new Set([...titles].flatMap((title) => titleGames(title, exact)));
    // The slug of "Cinder Vale Remastered 豪華版" does not prove the remaster. It still speaks
    // against "Quillon" next to it, unless every title leads to Quillon.
    const spoken = new Set([
      ...exactGames,
      ...[...titles].flatMap((title) => [...slugGames(title, exact)]),
    ]);
    const disputed = (games: Set<string>) =>
      [...spoken].some((id) => !games.has(id)) &&
      !byTitle.every((own) => own.some((id) => games.has(id)));
    if (exactGames.size > 0) {
      settle(productId, disputed(exactGames) ? spoken : exactGames, "title");
      continue;
    }
    // "Cinder Vale (Remastered)" only resembles the remaster. Next to a title that names anything
    // else, such as "Cinder Vale + Moss Grove Bundle", it does not say what the product is.
    const counts = (id: string, name: string, title: string) =>
      byTitle.every((games) => games.includes(id)) ||
      plainNames(title, edition).has(name) ||
      slugGames(title, exact).has(id);
    const depth = Math.max(0, ...lists.map((list) => list.length));
    for (let step = 0; step < depth; step++) {
      const hits = lists
        .flatMap((list) => list[step] ?? [])
        .map(({ title, method, names, year }) => ({
          method,
          year,
          games: names.flatMap((name) => gamesOf(name).filter((id) => counts(id, name, title))),
        }))
        .filter(({ games }) => games.length > 0);
      if (hits.length === 0) continue;
      const candidates = new Set(
        hits.flatMap(({ games, year }) =>
          year === undefined ? games : ofYear(games, year, known),
        ),
      );
      if (disputed(candidates)) {
        if (spoken.size > 1) settle(productId, spoken);
      } else if (candidates.size > 0) {
        // A year in the title is the store's word, so the platform has to agree with it.
        const dated = hits.some(({ year }) => year !== undefined);
        settle(productId, candidates, dated ? undefined : hits[0].method);
      }
      break;
    }
  }

  const open = [...several].filter(([, candidates]) => candidates.size <= MAX_CANDIDATES);
  const alone = open.flatMap(([, candidates]) => only(candidates) ?? []);
  const inPcStore = new Set(
    platform === "pc"
      ? (await rows(db, PC_STORE_SQL, [...new Set(alone)])).map((row) => row.game_id)
      : [],
  );
  for (const [productId, candidates] of open) {
    const { titles, packs, noPcOffer } = products.get(productId)!;
    const runsHere = (id: string) =>
      runsOnPlatform(platform, known.get(id)!.source, known.get(id)!.platforms);
    const runs = [...candidates].map((id) => {
      const sold = candidates.size === 1 && inPcStore.has(id);
      return { id, runs: sold || runsHere(id) };
    });
    const game = runs.every((candidate) => typeof candidate.runs === "boolean")
      ? only(new Set(runs.filter((candidate) => candidate.runs).map((candidate) => candidate.id)))
      : undefined;
    // A title of another game only gives way if the store cannot sell that game.
    const settled =
      game !== undefined &&
      fitsRest(productId, game) &&
      leads
        .get(productId)!
        .every(
          ({ games }) => isIn(game, games) || [...games].every((id) => runsHere(id) === false),
        );
    if (settled) {
      resolution.mapped.set(productId, { gameId: game, method: "platform" });
      continue;
    }
    // The question shows only one title. It offers no game that another title or the parent rules out.
    const offered = [...candidates].filter(
      (id) => fits(productId, id) && fitsParents(productId, id),
    );
    if (offered.length === 0) continue;
    const naming = leads
      .get(productId)!
      .filter(({ games }) => offered.every((id) => games.has(id)))
      .map((lead) => lead.title);
    // The pages of a pack can change places. Its review stays only if the title does too.
    const inOrder = packs.some((pack) => [...candidates].some((id) => share(pack, id) === "part"));
    const title = (inOrder ? naming.sort() : naming)[0] ?? [...titles][0];
    const plain = (name: string) => searchName(tidy(name));
    const sole = noPcOffer ? only(candidates) : undefined;
    const named =
      sole !== undefined && [...titles].every((own) => plain(own) === plain(nameOf(sole)));
    const keep = named ? sole : undefined;
    resolution.ambiguous.set(productId, { title, candidates: offered.sort(), keep });
  }
  return resolution;
}
