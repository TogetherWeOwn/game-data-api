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
  subtitleNames,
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
  /** The name of the record that the key found, before any merge. */
  record: string;
  /** The game that the record's merges end at, or null in a loop or past the limit. */
  game_id: string | null;
  name: string;
  source: string;
  platforms: string | null;
  released: number | null;
}

/** Keys to look up with one of the statements below. */
type Lookup = [sql: string | ((count: number) => string), keys: Iterable<string>];

/** Runs the lookups in one D1 round trip. Without a key there is none. */
async function lookUp<T = Row>(db: D1Database, ...lookups: Lookup[]): Promise<T[][]> {
  const parts = lookups.flatMap(([sql, keys], lookup) => {
    const all = [...new Set(keys)];
    // Fit twelve spellings per ordinary four-word title (< 70 KB of SQL),
    // while keeping each JSON offset within a 500-key array.
    const size = typeof sql === "string" ? BATCH : 12 * BATCH;
    return Array.from({ length: Math.ceil(all.length / size) }, (_, n) => {
      const batch = all.slice(n * size, (n + 1) * size);
      const query = typeof sql === "string" ? sql : sql(batch.length);
      const args = Array.from({ length: Math.ceil(batch.length / BATCH) }, (_, i) =>
        JSON.stringify(batch.slice(i * BATCH, (i + 1) * BATCH)),
      );
      return { lookup, statement: db.prepare(query).bind(...args) };
    });
  });
  const found: T[][] = lookups.map(() => []);
  if (parts.length === 0) return found;
  const results = await db.batch<T>(parts.map(({ statement }) => statement));
  for (const [n, { lookup }] of parts.entries()) found[lookup].push(...results[n].results);
  return found;
}

// The records that the keys find, each with the end of its merges. `hops = 0` keeps a record whose
// merges never end, so its key still counts as found. CROSS JOIN keeps the keys as the outer loop,
// so each key is one seek. Without table statistics, a plain JOIN let SQLite walk every row of the
// provider (the literal PK prefix) and rescan the keys for each: ~76M rows read per 500-key batch
// on staging.
const RECORD =
  "games.id, games.display_name, games.display_source, games.display_metadata, games.merged_into";
const recordSql = (
  records: string,
  keys = "SELECT value FROM json_each(?) AS keys",
) => `WITH RECURSIVE keys(value) AS (${keys}),
  chain(key, record, hops, id, name, source, metadata, merged_into) AS (
    SELECT keys.value, games.display_name, 0, ${RECORD} FROM keys ${records}
    UNION ALL
    SELECT chain.key, chain.record, chain.hops + 1, ${RECORD}
      FROM chain CROSS JOIN games ON games.id = chain.merged_into WHERE chain.hops < ${MAX_MERGE_HOPS}
  )
  SELECT key, record, CASE WHEN merged_into IS NULL THEN id END AS game_id, name, source,
    metadata->>'$.platforms' AS platforms, metadata->>'$.first_release_date' AS released
  FROM chain WHERE hops = 0 OR merged_into IS NULL`;
const idSql = (provider: "steam" | "igdb") =>
  recordSql(`CROSS JOIN game_external_ids AS ids ON ids.provider = '${provider}' AND ids.external_id = keys.value
      CROSS JOIN games ON games.id = ids.game_id`);
export const STEAM_SQL = idSql("steam");
export const IGDB_SQL = idSql("igdb");
const BY_NAME =
  "CROSS JOIN games INDEXED BY games_search_name_all ON games.search_name = keys.value";
export const NAME_SQL = recordSql(BY_NAME);
// Most tier names miss. VALUES supplies the same indexed seeks without reading a
// json_each row per spelling. Only the bounded offsets go into SQL, never the names.
const tierSql = (count: number) => {
  const values = Array.from(
    { length: count },
    (_, i) => `(?${1 + Math.floor(i / BATCH)}->>${i % BATCH})`,
  );
  return recordSql(BY_NAME, `VALUES ${values.join(",")}`);
};
const consoleTitleStateSql = (count: number) => `WITH actual AS MATERIALIZED (
    SELECT key, game_id, name, source, platforms FROM (${tierSql(count)}) WHERE game_id IS NOT NULL
  ), expected AS MATERIALIZED (
    SELECT value->>0, value->>1, value->>2, value->>3, value->>4 FROM json_each(?2)
  )
  SELECT json_extract('{}', ?3) WHERE
    EXISTS (SELECT * FROM actual EXCEPT SELECT * FROM expected)
    OR EXISTS (SELECT * FROM expected EXCEPT SELECT * FROM actual)`;
// The final backfill page can add namesakes in the same transaction that clears the marker.
const pcTierSql = (count: number) => `${tierSql(count)}
  UNION ALL SELECT '', '', NULL, '', '', NULL, NULL FROM pc_store_backfill`;
export const SLUG_SQL = recordSql("CROSS JOIN games ON games.slug = keys.value");
const SLUG_NAMES_SQL = recordSql(
  `CROSS JOIN games AS owner ON owner.slug = keys.value
   CROSS JOIN games INDEXED BY games_search_name_all ON games.search_name = owner.search_name`,
);
/** For games whose id is known already. */
export const GAME_SQL = recordSql("CROSS JOIN games ON games.id = keys.value");
// A competing claim makes the store evidence inconclusive for both games,
// regardless of which one owns the mapping. A null game_id signals an
// incomplete backfill in the same read as the store evidence.
export const pcStoreSql = (gameIds: "?1" | "?4") => `SELECT keys.value AS game_id, EXISTS (
    SELECT 1 FROM pc_store_conflicts AS other
    WHERE other.provider = ids.provider AND other.external_id = ids.external_id
  ) AS disputed
  FROM json_each(${gameIds}) AS keys
  CROSS JOIN game_external_ids AS ids INDEXED BY game_external_ids_game ON ids.game_id = keys.value
  WHERE ids.provider IN ('steam', 'gog', 'epic')
  UNION ALL
  SELECT keys.value, 1 FROM json_each(${gameIds}) AS keys
  WHERE EXISTS (SELECT 1 FROM pc_store_conflicts WHERE game_id = keys.value)
  UNION ALL SELECT NULL, 0 FROM pc_store_backfill`;

const PC_STORE_SOLD = 1;
const PC_STORE_DISPUTED = 2;

interface PcStoreEvidence {
  games: Map<string, number>;
  backfill: Set<boolean>;
  subtitles: Map<string, Row[]>;
}

export function soldOnPc(flags = 0): boolean {
  return (flags & PC_STORE_SOLD) !== 0;
}

export function disputedOnPc(flags = 0): boolean {
  return (flags & PC_STORE_DISPUTED) !== 0;
}

/** A game can have both disputed and independent store IDs. */
export async function pcStoreEvidence(db: D1Database, ids: string[]) {
  const [rows] = await lookUp<{ game_id: string | null; disputed: number }>(db, [
    pcStoreSql("?1"),
    ids,
  ]);
  const games = new Map<string, number>(ids.map((id) => [id, 0]));
  for (const { game_id, disputed } of rows) {
    if (game_id === null) continue;
    games.set(game_id, games.get(game_id)! | (disputed ? PC_STORE_DISPUTED : PC_STORE_SOLD));
  }
  return { games, backfilling: rows.some(({ game_id }) => game_id === null) };
}

/** Abort the publication batch if any PC evidence used by the resolver changed. */
export function guardPcStoreEvidence(
  db: D1Database,
  { games, backfill, subtitles }: PcStoreEvidence,
): D1PreparedStatement[] {
  const entries = [...games];
  const guards = Array.from({ length: Math.ceil(entries.length / BATCH) }, (_, n) => {
    const batch = entries.slice(n * BATCH, (n + 1) * BATCH);
    // As with the catalog lease guard, inserting the singleton key aborts the transaction.
    return db
      .prepare(`
      WITH actual AS MATERIALIZED (${pcStoreSql("?1")}),
      flags AS (
        SELECT game_id, max(1 - disputed) + 2 * max(disputed) AS value
        FROM actual WHERE game_id IS NOT NULL GROUP BY game_id
      )
      INSERT INTO catalog_refresh_lock (id) SELECT 1 WHERE
        ?3 != 1 OR EXISTS (SELECT 1 FROM actual WHERE game_id IS NULL) != ?4
        OR EXISTS (
          SELECT 1 FROM json_each(?2) AS expected
          LEFT JOIN flags ON flags.game_id = expected.key
          WHERE coalesce(flags.value, 0) != expected.value
        )
    `)
      .bind(
        JSON.stringify(batch.map(([id]) => id)),
        JSON.stringify(Object.fromEntries(batch)),
        backfill.size,
        Number(backfill.has(true)),
      );
  });
  // Recheck even the spellings that missed. A new match can change the winner
  // without changing any of the previously known games.
  const names = [...subtitles.keys()];
  for (let start = 0; start < names.length; start += BATCH) {
    const keys = names.slice(start, start + BATCH);
    const expected = keys.flatMap((key) =>
      subtitles.get(key)!.map((row) => [key, row.game_id, row.source, row.platforms]),
    );
    guards.push(
      db
        .prepare(`
          WITH current AS MATERIALIZED (
            SELECT key, game_id, source, platforms FROM (${tierSql(keys.length)})
          ), expected AS MATERIALIZED (
            SELECT value->>0, value->>1, value->>2, value->>3 FROM json_each(?2)
          )
          INSERT INTO catalog_refresh_lock (id) SELECT 1 WHERE
            EXISTS (SELECT * FROM current EXCEPT SELECT * FROM expected)
            OR EXISTS (SELECT * FROM expected EXCEPT SELECT * FROM current)
        `)
        .bind(JSON.stringify(keys), JSON.stringify(expected)),
    );
  }
  return guards;
}

export async function terminals(
  db: D1Database,
  gameIds: Iterable<string>,
): Promise<Map<string, string>> {
  const [found] = await lookUp(db, [GAME_SQL, gameIds]);
  return new Map(found.flatMap(({ key, game_id }) => (game_id === null ? [] : [[key, game_id]])));
}

interface CatalogGame {
  name: string;
  source: string;
  platforms: string[];
  year: number | null;
}

interface Matches {
  games: Map<string, Set<string>>;
  /** The name of the record that each key found. */
  found: Map<string, string>;
}

function matches(rows: Row[], known: Map<string, CatalogGame>): Matches {
  const games = new Map<string, Set<string>>();
  for (const { key, game_id, name, source, platforms, released } of rows) {
    if (game_id === null) continue;
    const year = released === null ? null : new Date(released * 1000).getUTCFullYear();
    known.set(game_id, { name, source, platforms: gamePlatforms(platforms), year });
    games.set(key, (games.get(key) ?? new Set()).add(game_id));
  }
  return { games, found: new Map(rows.map(({ key, record }) => [key, record])) };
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
    found: new Map([...found.found].map(([key, name]) => [`${prefix}${key}`, name])),
  };
}

export function titleHint(productId: string, meta: OfferMeta | undefined): CatalogHint | null {
  if (meta === undefined) return null;
  if ((meta.kind !== "game" && meta.kind !== "edition") || meta.title === undefined)
    return { productId };
  return { productId, title: meta.title, edition: meta.edition, exactTitle: true };
}

export type Platform = "pc" | "mac" | "switch";

export const PLATFORM_NAMES: Record<Platform, readonly string[]> = {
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
  pcStores?: PcStoreEvidence;
  /** `keep` is the game that an existing link may stay on. A new link still needs a review. */
  ambiguous: Map<
    string,
    { title: string; candidates: string[]; keep?: string; disputed?: boolean }
  >;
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
  return platforms.length > 0
    ? PLATFORM_NAMES[platform].some((name) => platforms.includes(name))
    : null;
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
  slugTitles?: Set<string>;
  /** The titles that may sell more than one game. */
  packs: Contents[];
  /** The page and the parent of each row. */
  sources: Pick<CatalogHint, "page" | "parent">[];
  exact: boolean;
  noPcOffer: boolean;
  editions?: Map<string, string>;
}

/**
 * For a console store, which gives no more than a title. Most games never came to a console, so the
 * title has to be the name of exactly one game there, and of none whose platforms are unknown.
 */
export async function resolveConsoleTitles(
  db: D1Database,
  hints: readonly CatalogHint[],
  platform: Platform,
  staleCatalogError?: string,
): Promise<Resolution & { guards: D1PreparedStatement[] }> {
  const titles = new Map(
    hints.flatMap(({ productId, title, edition }) => {
      if (!title || !searchName(title)) return [];
      // Steam writes "Quillon™" and IGDB "Quillon". Each spelling can lead to another game.
      const names = [searchName(title)];
      const subtitles: string[] = [];
      for (const tier of titleTiers(title, edition, true)) {
        if (tier.method === "edition_base" || tier.year !== undefined) continue;
        (tier.method === "platform" ? subtitles : names).push(...tier.names);
      }
      return [[productId, { title, names, subtitles }] as const];
    }),
  );
  const known = new Map<string, CatalogGame>();
  const keys = [
    ...new Set([...titles.values()].flatMap(({ names, subtitles }) => [...names, ...subtitles])),
  ];
  const [nameRows] = await lookUp(db, [tierSql, keys]);
  const named = matches(nameRows, known);
  const guards: D1PreparedStatement[] = [];
  if (staleCatalogError) {
    const expectedByKey = new Map<string, [string, string, string, string, string | null][]>();
    for (const { key, game_id, name, source, platforms } of nameRows) {
      if (game_id === null) continue;
      let list = expectedByKey.get(key);
      if (list === undefined) {
        list = [];
        expectedByKey.set(key, list);
      }
      list.push([key, game_id, name, source, platforms]);
    }
    // Use the same candidate query and chunk size as planning so the commit sees catalog imports too.
    for (let offset = 0; offset < keys.length; offset += BATCH) {
      const terms = keys.slice(offset, offset + BATCH);
      const expected = terms.flatMap((key) => expectedByKey.get(key) ?? []);
      guards.push(
        db
          .prepare(consoleTitleStateSql(terms.length))
          .bind(JSON.stringify(terms), JSON.stringify(expected), staleCatalogError),
      );
    }
  }
  const resolution: Resolution = { mapped: new Map(), ambiguous: new Map() };
  for (const [productId, { title, names, subtitles }] of titles) {
    const candidatesFor = (keys: string[]) => {
      const games = new Set(keys.flatMap((name) => [...(named.games.get(name) ?? [])]));
      return [...games].flatMap((id) => {
        const { name, source, platforms } = known.get(id)!;
        const runs = runsOnPlatform(platform, source, platforms);
        return isSameTitle(title, name) && runs !== false ? [{ id, runs }] : [];
      });
    };
    const own = candidatesFor(names.filter((name) => !subtitles.includes(name)));
    const candidates = own.length ? own : candidatesFor(subtitles);
    if (candidates.length === 1 && candidates[0].runs)
      resolution.mapped.set(productId, { gameId: candidates[0].id, method: "platform" });
    else if (candidates.length > 0)
      resolution.ambiguous.set(productId, {
        title,
        candidates: candidates.map(({ id }) => id).sort(),
      });
  }
  return { ...resolution, guards };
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
      if (hint.titleFromSlug) (product.slugTitles ??= new Set()).add(hint.title);
      if (hint.edition) (product.editions ??= new Map()).set(hint.title, hint.edition);
      const sold = contents(hint.title, hint.edition);
      if (sold.bundle || sold.parts.length > 1) product.packs.push(sold);
    }
    if (hint.page || hint.parent) product.sources.push({ page: hint.page, parent: hint.parent });
    products.set(hint.productId, product);
  }
  const all = [...products.values()];
  const wanted = (prefix: string) =>
    all.flatMap((product) =>
      [...product.ids].filter((id) => id.startsWith(prefix)).map((id) => id.slice(prefix.length)),
    );
  const known = new Map<string, CatalogGame>();
  const [steamRows, igdbRows] = await lookUp(
    db,
    [STEAM_SQL, wanted("steam:")],
    [IGDB_SQL, wanted("igdb:")],
  );
  const steam = prefixed("steam:", matches(steamRows, known));
  const igdb = prefixed("igdb:", matches(igdbRows, known));
  const ids: Matches = {
    games: new Map([...steam.games, ...igdb.games]),
    found: new Map([...steam.found, ...igdb.found]),
  };
  const foundIds = (product: Product) => [...product.ids].filter((id) => ids.found.has(id));
  const needTitles = all.filter(
    (product) => foundIds(product).length === 0 || product.packs.length > 0,
  );
  const titles = [...new Set(needTitles.flatMap((product) => [...product.titles]))];
  const names = [
    ...titles.map((title) => searchName(title)),
    ...all.flatMap((product) => product.packs.flatMap(partNames)),
  ];
  const sourceIds = all.flatMap(({ sources }) =>
    sources.flatMap(({ page, parent }) => [...(page?.gameIds ?? []), ...(parent?.gameIds ?? [])]),
  );
  const slugs = needTitles
    .filter((product) => !product.exact)
    .flatMap((product) => [...product.titles].flatMap((title) => catalogSlug(title) || []));
  const [nameRows, sourceRows, slugRows, slugNameRows] = await lookUp(
    db,
    [NAME_SQL, names],
    [GAME_SQL, sourceIds],
    [SLUG_SQL, slugs],
    [
      SLUG_NAMES_SQL,
      needTitles
        .filter((product) => !product.exact)
        .flatMap(({ slugTitles }) =>
          [...(slugTitles ?? [])].flatMap((title) => catalogSlug(title) || []),
        ),
    ],
  );
  const byName = matches(nameRows, known);
  const sourceGames = matches(sourceRows, known).games;
  const gamesOfSource = (gameIds: string[] = []) =>
    gameIds.flatMap((id) => [...(sourceGames.get(id) ?? [])]);
  const nameOf = (id: string) => known.get(id)!.name;
  const share = (pack: Contents, id: string) =>
    shareOf(pack, { id, name: nameOf(id) }, byName.games);
  const inPack = (productId: string, game: string) =>
    products.get(productId)!.packs.some((pack) => share(pack, game) === "part");
  // Shorter slugs are whole, also IGDB's own ("belmonts" for "Belmont’s").
  const bySlug = matches(
    slugRows.filter(
      ({ key, record }) => key.length < TITLE_SLUG_MAX - 1 || catalogSlug(record) === key,
    ),
    known,
  );
  /** Exact titles are not read as slugs, even if another product of the batch has the same one. */
  const slugGames = (title: string, exact: boolean) =>
    (exact ? undefined : bySlug.games.get(catalogSlug(title) ?? "")) ?? new Set();
  const bySlugName = matches(slugNameRows, known).games;
  const matchesSlugName = (title: string, slug: string) => {
    const name = bySlug.found.get(slug) ?? "";
    // A store can write the pack "Quillon + Cinder Vale" with any other separator.
    return (
      title === slug ||
      [name, name.replaceAll(" + ", " ")].some((own) => unslugged(own) === unslugged(title))
    );
  };
  const slugNamesakes = (title: string, { exact, slugTitles }: Product) => {
    const slug = catalogSlug(title) ?? "";
    return slugTitles?.has(title) &&
      slugGames(title, exact).size > 0 &&
      matchesSlugName(title, slug)
      ? bySlugName.get(slug)
      : undefined;
  };
  // Even a parent known only by name can rule out a guessed title.
  const canInfer = ({ titles, packs, sources }: Product) =>
    titles.size === 1 && packs.length === 0 && !sources.some(({ parent }) => parent !== undefined);
  const titleGames = (title: string, product: Product) => {
    const { exact, editions } = product;
    const named = [...(byName.games.get(searchName(title)) ?? [])];
    if (exact) return named;
    const slug = catalogSlug(title) ?? "";
    const name = bySlug.found.get(slug) ?? "";
    // The slug loses the position of a separator. Check all such readings together.
    if (
      name &&
      canInfer(product) &&
      subtitleNames(title, editions?.get(title)).includes(searchName(name))
    )
      return named;
    return [
      ...named,
      ...(matchesSlugName(title, slug)
        ? (slugNamesakes(title, product) ?? slugGames(title, exact))
        : []),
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
    const product = products.get(productId)!;
    return (
      gamesOfSource(parentIds).every((game) => game === id) &&
      [...product.titles].some((title) => only(new Set(titleGames(title, product))) === id)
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
    if (fitting) resolution.mapped.set(productId, { gameId: parent, method: "title" });
    return fitting;
  };
  const runsHere = (id: string) =>
    runsOnPlatform(platform, known.get(id)!.source, known.get(id)!.platforms);
  /** Without a method, the title does not prove the game and the platform has to. */
  const settle = (productId: string, found: Set<string>, method?: MatchMethod) => {
    const game = only(found);
    if (
      method &&
      game &&
      fits(productId, game) &&
      method !== "platform" &&
      !onlyRetired(known.get(game)!)
    )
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
      games: new Set(titleGames(title, product)),
      edition: false,
    }));
    if (own.length > 0 && own.every(({ games }) => games.size > 0)) {
      leads.set(productId, own);
      settle(productId, new Set(own.flatMap(({ games }) => [...games])), "title");
    } else unmatched.push(productId);
  }

  const tiers = new Map(
    unmatched.map((productId) => {
      const product = products.get(productId)!;
      const { titles, editions } = product;
      return [
        productId,
        [...titles].map((title) =>
          titleTiers(title, editions?.get(title), canInfer(product)).map((tier) => ({
            ...tier,
            title,
          })),
        ),
      ];
    }),
  );
  const checked = new Set(names);
  const tierNames = new Set(
    [...tiers.values()].flat(2).flatMap((tier) =>
      // Read subtitle names together, including names used by another product.
      tier.method === "platform" && platform === "pc"
        ? tier.names
        : tier.names.filter((name) => !checked.has(name)),
    ),
  );
  const [tierRows] = await lookUp(db, [platform === "pc" ? pcTierSql : tierSql, tierNames]);
  const byTier = matches(tierRows, known);
  const gamesOf = (name: string) => [
    ...((tierNames.has(name) ? byTier : byName).games.get(name) ?? []),
  ];
  const hasGames = ({ names }: { names: string[] }) =>
    names.some((name) => gamesOf(name).length > 0);
  // Check every inferred subtitle before choosing a tier, including titles with no edition base.
  const subtitles = new Map<string, Row[]>();
  const inferred = new Map<string, Set<string>>();
  for (const [productId, lists] of tiers) {
    if (lists.length !== 1) continue;
    const first = lists[0].find(hasGames);
    // "Café Lune: Deluxe" and "Café: Lune Deluxe" are both readings of the full
    // title. A match at the release suffix must not hide another possible break.
    const subtitle = lists[0].find((tier) => tier.method === "platform");
    if (!first || !subtitle?.names.length) continue;
    if (first.method === "respelled") {
      if (!subtitle.names.some((name) => first.names.includes(name) && gamesOf(name).length))
        continue;
      first.names = [...new Set([...first.names, ...subtitle.names])];
      first.reviewTitle = subtitle.reviewTitle;
    } else if (first.method !== "platform" && first.method !== "edition_base") continue;

    // Guard the original lookup and every tier, including cleaned titles and
    // edition bases that missed before subtitle inference.
    subtitles.set(searchName(first.title), []);
    for (const tier of lists[0]) {
      for (const name of tier.names) subtitles.set(name, []);
    }
    if (first.method !== "platform") continue;
    const games = new Set(first.names.flatMap(gamesOf));
    // Over-limit candidates only matter if they can rule out an edition base.
    if (
      games.size <= MAX_CANDIDATES ||
      lists[0].some((tier) => tier.method === "edition_base" && hasGames(tier))
    )
      inferred.set(productId, games);
  }
  const pcStores: PcStoreEvidence = { games: new Map(), backfill: new Set(), subtitles };
  if (platform === "pc" && tierNames.size > 0) {
    pcStores.backfill.add(tierRows.some(({ key }) => key === ""));
  }
  const storeFlags = (id: string) => pcStores.games.get(id);
  const checkStores = async (ids: string[]) => {
    if (platform !== "pc") return;
    const needed = ids.filter((id) => !pcStores.games.has(id));
    if (needed.length === 0) return;
    const { games, backfilling } = await pcStoreEvidence(db, needed);
    pcStores.backfill.add(backfilling);
    for (const [id, flags] of games) pcStores.games.set(id, flags);
  };
  await checkStores([...inferred.values()].flatMap((games) => [...games]));
  for (const [productId, lists] of tiers) {
    const product = products.get(productId)!;
    const { editions, exact, titles } = product;
    const subtitle = inferred.get(productId);
    // A pending subtitle still rules out publishing the weaker edition base.
    if (subtitle && pcStores.backfill.has(true)) continue;
    if (
      subtitle &&
      lists[0].some((tier) => tier.method === "edition_base" && hasGames(tier)) &&
      [...subtitle].every((id) => runsHere(id) === false && !storeFlags(id))
    ) {
      lists[0] = lists[0].filter(({ method }) => method !== "platform");
    }
    // The closest games of each title. "Veilbound: Ultimate Edition" leads to its own entry first.
    const byTitle = lists.map(
      (list) =>
        list.map(({ names }) => names.flatMap(gamesOf)).find((games) => games.length > 0) ?? [],
    );
    leads.set(
      productId,
      lists.flatMap((list, n) => {
        const title = [...titles][n];
        const own = titleGames(title, product);
        if (own.length > 0) return { title, games: new Set(own), edition: false };
        const tier = list.find(hasGames);
        if (tier === undefined) {
          const games = slugGames(title, exact);
          return games.size > 0 ? { title, games, edition: false } : [];
        }
        const dated = tier.year === undefined ? [] : ofYear(byTitle[n], tier.year, known);
        const games = new Set(dated.length > 0 ? dated : byTitle[n]);
        return { title: tier.reviewTitle ?? title, games, edition: tier.method === "edition_base" };
      }),
    );
    if (takesParent(productId)) continue;
    const exactGames = new Set([...titles].flatMap((title) => titleGames(title, product)));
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
      plainNames(title, editions?.get(title)).has(name) ||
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
  // A console-only platform list can be incomplete for any namesake.
  await checkStores(open.flatMap(([, candidates]) => [...candidates]));
  for (const [productId, candidates] of open) {
    const product = products.get(productId)!;
    const { titles, packs, noPcOffer } = product;
    const runs = [...candidates].map((id) => {
      const sold = soldOnPc(storeFlags(id));
      if (disputedOnPc(storeFlags(id)) && !sold) return { id, runs: null };
      return { id, runs: sold || runsHere(id) };
    });
    const game = runs.every((candidate) => typeof candidate.runs === "boolean")
      ? only(new Set(runs.filter((candidate) => candidate.runs).map((candidate) => candidate.id)))
      : undefined;
    // A title of another game only gives way if the store cannot sell that game.
    const settled =
      game !== undefined &&
      (!pcStores.backfill.has(true) || runsHere(game) === true) &&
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
    // A reviewer gets the same slug and cannot tell the releases apart either.
    if ([...titles].some((title) => (slugNamesakes(title, product)?.size ?? 0) > 1)) continue;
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
    resolution.ambiguous.set(productId, {
      title,
      candidates: offered.sort(),
      keep,
      disputed: [...candidates].some((id) => disputedOnPc(storeFlags(id))) || undefined,
    });
  }
  if (pcStores.games.size > 0 || subtitles.size > 0) {
    // Include candidates whose store evidence was only needed for a tie.
    for (const rows of [nameRows, tierRows]) {
      for (const { key, game_id } of rows) {
        if (game_id && pcStores.games.has(game_id)) subtitles.set(key, []);
      }
    }
    // gamesOf reuses the initial lookup for keys skipped by the tier query.
    for (const row of nameRows) {
      if (!tierNames.has(row.key)) subtitles.get(row.key)?.push(row);
    }
    for (const row of tierRows) subtitles.get(row.key)?.push(row);
    resolution.pcStores = pcStores;
  }
  return resolution;
}
