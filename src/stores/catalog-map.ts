import type { CatalogHint, OfferMeta } from "../prices/types";
import { searchName, TITLE_SLUG_MAX, titleSlug } from "../catalog/model";
import { titleVariants, type VariantMethod } from "./title-variants";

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
  SELECT chain.start AS key, chain.id AS game_id FROM chain JOIN games ON games.id = chain.id WHERE games.merged_into IS NULL`;

export async function terminals(
  db: D1Database,
  gameIds: Iterable<string>,
): Promise<Map<string, string>> {
  const found = await rows(db, TERMINAL_SQL, [...new Set(gameIds)]);
  return new Map(found.map((row) => [row.key, row.game_id]));
}

interface Matches {
  games: Map<string, Set<string>>;
  found: Set<string>;
}

async function matches(
  db: D1Database,
  sql: string,
  keys: string[],
  keep: (row: Row) => boolean = () => true,
): Promise<Matches> {
  const found = (await rows(db, sql, [...new Set(keys)])).filter(keep);
  const canonical = await terminals(
    db,
    found.map((row) => row.game_id),
  );
  const games = new Map<string, Set<string>>();
  for (const row of found) {
    const game = canonical.get(row.game_id);
    if (game === undefined) continue;
    games.set(row.key, (games.get(row.key) ?? new Set()).add(game));
  }
  return { games, found: new Set(found.map((row) => row.key)) };
}

function catalogSlug(title: string): string | null {
  const slug = titleSlug(title);
  if (titleSlug(title, Infinity) !== slug) return null;
  return slug.startsWith("game-") ? `title-${slug}` : slug;
}

function only(games: Set<string>): string | undefined {
  return games.size === 1 ? [...games][0] : undefined;
}

function prefixed(prefix: string, found: Matches): Matches {
  return {
    games: new Map([...found.games].map(([key, games]) => [`${prefix}${key}`, games])),
    found: new Set([...found.found].map((key) => `${prefix}${key}`)),
  };
}

export function titleHint(productId: string, meta: OfferMeta | undefined): CatalogHint | null {
  if (meta === undefined) return null;
  if ((meta.kind !== "game" && meta.kind !== "edition") || meta.title === undefined)
    return { productId };
  return { productId, title: meta.title, edition: meta.edition, exactTitle: true };
}

export type Platform = "pc" | "mac";

const PLATFORM_NAMES: Record<Platform, string> = { pc: "PC (Microsoft Windows)", mac: "Mac" };

export function storePlatform(store: string): Platform {
  return store === "macgamestore" ? "mac" : "pc";
}

export type MatchMethod = "id" | "title" | VariantMethod | "platform";

export interface Resolution {
  mapped: Map<string, { gameId: string; method: MatchMethod }>;
  ambiguous: Map<string, { title: string; candidates: string[] }>;
}

const GAME_PLATFORMS_SQL = `SELECT games.id AS key, games.id AS game_id, games.display_source AS source,
    games.display_metadata->>'$.platforms' AS platforms
  FROM json_each(?) AS keys JOIN games ON games.id = keys.value`;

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
  return platforms.length > 0 ? platforms.includes(PLATFORM_NAMES[platform]) : null;
}

async function onPlatform(
  db: D1Database,
  platform: Platform,
  gameIds: Iterable<string>,
): Promise<Map<string, boolean | null>> {
  const found = (await rows(db, GAME_PLATFORMS_SQL, [...new Set(gameIds)])) as (Row & {
    source: string;
    platforms: string | null;
  })[];
  return new Map(
    found.map((row) => [
      row.game_id,
      runsOnPlatform(platform, row.source, gamePlatforms(row.platforms)),
    ]),
  );
}

export async function resolveCatalogGames(
  db: D1Database,
  hints: readonly CatalogHint[],
  platform: Platform = "pc",
): Promise<Map<string, string>> {
  const { mapped } = await resolveCatalogMatches(db, hints, platform);
  return new Map([...mapped].map(([productId, match]) => [productId, match.gameId]));
}

export async function resolveCatalogMatches(
  db: D1Database,
  hints: readonly CatalogHint[],
  platform: Platform = "pc",
): Promise<Resolution> {
  const products = new Map<
    string,
    { ids: Set<string>; titles: Set<string>; exact: boolean; edition?: string }
  >();
  for (const hint of hints) {
    const product = products.get(hint.productId) ?? {
      ids: new Set(),
      titles: new Set(),
      exact: false,
    };
    if (hint.exactTitle) product.exact = true;
    if (hint.steamAppId) product.ids.add(`steam:${hint.steamAppId}`);
    if (hint.igdbId) product.ids.add(`igdb:${hint.igdbId}`);
    if (hint.title && searchName(hint.title)) product.titles.add(hint.title);
    if (hint.edition) product.edition = hint.edition;
    products.set(hint.productId, product);
  }
  const all = [...products.values()];
  const wanted = (prefix: string) =>
    all.flatMap((product) =>
      [...product.ids].filter((id) => id.startsWith(prefix)).map((id) => id.slice(prefix.length)),
    );
  const steam = prefixed("steam:", await matches(db, STEAM_SQL, wanted("steam:")));
  const igdb = prefixed("igdb:", await matches(db, IGDB_SQL, wanted("igdb:")));
  const ids: Matches = {
    games: new Map([...steam.games, ...igdb.games]),
    found: new Set([...steam.found, ...igdb.found]),
  };
  const needTitles = all.filter((product) => ![...product.ids].some((id) => ids.found.has(id)));
  const titles = [...new Set(needTitles.flatMap((product) => [...product.titles]))];
  const byName = await matches(
    db,
    NAME_SQL,
    titles.map((title) => searchName(title)),
  );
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
    (row) => row.key.length < TITLE_SLUG_MAX - 1 || catalogSlug(row.name ?? "") === row.key,
  );
  const titleGames = (title: string, exact: boolean) => {
    if (exact) return [...(byName.games.get(searchName(title)) ?? [])];
    const slug = catalogSlug(title);
    return [
      ...(byName.games.get(searchName(title)) ?? []),
      ...(slug ? (bySlug.games.get(slug) ?? []) : []),
    ];
  };

  const resolution: Resolution = { mapped: new Map(), ambiguous: new Map() };
  const unmatched: string[] = [];
  const several = new Map<string, { candidates: Set<string>; method: MatchMethod }>();
  for (const [productId, product] of products) {
    const knownIds = [...product.ids].filter((id) => ids.found.has(id));
    if (knownIds.some((id) => !ids.games.has(id))) continue;
    if (knownIds.length > 0) {
      const game = only(new Set(knownIds.flatMap((id) => [...(ids.games.get(id) ?? [])])));
      if (game !== undefined) resolution.mapped.set(productId, { gameId: game, method: "id" });
      continue;
    }
    const candidates = new Set(
      [...product.titles].flatMap((title) => titleGames(title, product.exact)),
    );
    const game = only(candidates);
    if (game !== undefined) resolution.mapped.set(productId, { gameId: game, method: "title" });
    else if (candidates.size > 1) several.set(productId, { candidates, method: "title" });
    else if (product.titles.size > 0) unmatched.push(productId);
  }

  const variants = new Map(
    unmatched.map((productId) => {
      const product = products.get(productId)!;
      return [
        productId,
        [...product.titles].flatMap((title) => titleVariants(title, product.edition)),
      ];
    }),
  );
  const byVariant = await matches(
    db,
    NAME_SQL,
    [...variants.values()].flatMap((list) => list.map((variant) => variant.name)),
  );
  for (const [productId, list] of variants) {
    for (const method of ["cleaned", "edition_base"] as const) {
      const candidates = new Set(
        list
          .filter((variant) => variant.method === method)
          .flatMap((variant) => [...(byVariant.games.get(variant.name) ?? [])]),
      );
      if (candidates.size === 0) continue;
      const game = only(candidates);
      if (game !== undefined) resolution.mapped.set(productId, { gameId: game, method });
      else several.set(productId, { candidates, method });
      break;
    }
  }

  const open = [...several].filter(([, entry]) => entry.candidates.size <= MAX_CANDIDATES);
  const runs = await onPlatform(
    db,
    platform,
    open.flatMap(([, entry]) => [...entry.candidates]),
  );
  for (const [productId, entry] of open) {
    const known = [...entry.candidates].every(
      (candidate) => typeof runs.get(candidate) === "boolean",
    );
    const game = known
      ? only(new Set([...entry.candidates].filter((candidate) => runs.get(candidate) === true)))
      : undefined;
    if (game !== undefined) {
      resolution.mapped.set(productId, { gameId: game, method: "platform" });
      continue;
    }
    const title = [...products.get(productId)!.titles][0];
    resolution.ambiguous.set(productId, { title, candidates: [...entry.candidates].sort() });
  }
  return resolution;
}
