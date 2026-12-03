import { searchName, titleSlug } from "../catalog/model";

/**
 * What a reseller tells us about one of its products that can tie it to a catalog game. IGDB has
 * no ids for resellers (GMG, 2Game), so the bridge is the Steam app id the reseller lists, then
 * the game's current title. Several hints for one product are pooled.
 */
export interface CatalogHint {
  productId: string;
  steamAppId?: string;
  /** A title, or a title slug; compared with each game's current title and current slug. */
  title?: string;
}

const BATCH = 500;
/** Longer merge chains are treated as broken and left unmapped. */
const MAX_MERGE_HOPS = 32;

async function rows(db: D1Database, sql: string, keys: string[]): Promise<{ key: string; game_id: string }[]> {
  const found: { key: string; game_id: string }[] = [];
  for (let offset = 0; offset < keys.length; offset += BATCH) {
    const { results } = await db.prepare(sql).bind(JSON.stringify(keys.slice(offset, offset + BATCH))).all<{ key: string; game_id: string }>();
    found.push(...results);
  }
  return found;
}

const STEAM_SQL = `SELECT ids.external_id AS key, ids.game_id AS game_id
  FROM json_each(?) AS keys
  JOIN game_external_ids AS ids ON ids.provider = 'steam' AND ids.external_id = keys.value`;
// Current title or current slug only: a renamed game keeps its old slug in game_slugs, and that
// old name may now belong to a different game. Merged records stay eligible (a store record
// merged into a differently named game still identifies it); every hit is resolved through
// merged_into before ambiguity is judged. Two indexed equality lookups:
// games_search_name_all (migration 0008) and the unique slug index.
export const NAME_SQL = `SELECT keys.value AS key, games.id AS game_id
  FROM json_each(?) AS keys
  JOIN games INDEXED BY games_search_name_all ON games.search_name = keys.value`;
export const SLUG_SQL = `SELECT keys.value AS key, games.id AS game_id
  FROM json_each(?) AS keys
  JOIN games ON games.slug = keys.value`;
// Follows merged_into to the game that was not merged; a cycle never reaches one.
const TERMINAL_SQL = `WITH RECURSIVE chain(start, id, hops) AS (
    SELECT value, value, 0 FROM json_each(?)
    UNION ALL
    SELECT chain.start, games.merged_into, chain.hops + 1
      FROM chain JOIN games ON games.id = chain.id
      WHERE games.merged_into IS NOT NULL AND chain.hops < ${MAX_MERGE_HOPS}
  )
  SELECT chain.start AS key, chain.id AS game_id FROM chain JOIN games ON games.id = chain.id WHERE games.merged_into IS NULL`;

async function terminals(db: D1Database, gameIds: Iterable<string>): Promise<Map<string, string>> {
  const found = await rows(db, TERMINAL_SQL, [...new Set(gameIds)]);
  return new Map(found.map((row) => [row.key, row.game_id]));
}

interface Matches {
  /** key → the canonical games it reaches. */
  games: Map<string, Set<string>>;
  /** Keys the catalog knows, including those whose merge chain never ends. */
  found: Set<string>;
}

async function matches(db: D1Database, sql: string, keys: string[]): Promise<Matches> {
  const found = await rows(db, sql, [...new Set(keys)]);
  const canonical = await terminals(db, found.map((row) => row.game_id));
  const games = new Map<string, Set<string>>();
  for (const row of found) {
    const game = canonical.get(row.game_id);
    if (game === undefined) continue;
    games.set(row.key, (games.get(row.key) ?? new Set()).add(game));
  }
  return { games, found: new Set(found.map((row) => row.key)) };
}

/** The slug a catalog import gives this title: `game-…` is reserved, so imports store `title-game-…`. */
function catalogSlug(title: string): string {
  const slug = titleSlug(title);
  return slug.startsWith("game-") ? `title-${slug}` : slug;
}

function only(games: Set<string>): string | undefined {
  return games.size === 1 ? [...games][0] : undefined;
}

/**
 * Product id → catalog game id, for products whose evidence points at exactly one game. Steam
 * evidence decides when the catalog knows any of the product's Steam ids; conflicting Steam ids,
 * or one whose merge chain never ends, leave the product unmapped rather than falling back to
 * titles. The rest stay unmapped.
 */
export async function resolveCatalogGames(db: D1Database, hints: readonly CatalogHint[]): Promise<Map<string, string>> {
  const products = new Map<string, { steam: Set<string>; titles: Set<string> }>();
  for (const hint of hints) {
    const product = products.get(hint.productId) ?? { steam: new Set(), titles: new Set() };
    if (hint.steamAppId) product.steam.add(hint.steamAppId);
    if (hint.title && searchName(hint.title)) product.titles.add(hint.title);
    products.set(hint.productId, product);
  }
  const all = [...products.values()];
  const steam = await matches(db, STEAM_SQL, all.flatMap((product) => [...product.steam]));
  // Any Steam id the catalog knows is decisive, even when its merge chain is broken.
  const needTitles = all.filter((product) => ![...product.steam].some((id) => steam.found.has(id)));
  const titles = [...new Set(needTitles.flatMap((product) => [...product.titles]))];
  const byName = await matches(db, NAME_SQL, titles.map((title) => searchName(title)));
  // Titles like "大神" have no slug; they still match by name.
  const bySlug = await matches(db, SLUG_SQL, titles.map((title) => catalogSlug(title)).filter(Boolean));
  const titleGames = (title: string) => [
    ...(byName.games.get(searchName(title)) ?? []),
    ...(bySlug.games.get(catalogSlug(title)) ?? []),
  ];

  const mapped = new Map<string, string>();
  for (const [productId, product] of products) {
    const knownSteam = [...product.steam].filter((id) => steam.found.has(id));
    if (knownSteam.some((id) => !steam.games.has(id))) continue;
    const candidates = knownSteam.length > 0
      ? new Set([...product.steam].flatMap((id) => [...(steam.games.get(id) ?? [])]))
      : new Set([...product.titles].flatMap(titleGames));
    const game = only(candidates);
    if (game !== undefined) mapped.set(productId, game);
  }
  return mapped;
}
