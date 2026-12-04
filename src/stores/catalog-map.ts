import type { CatalogHint } from "../prices/types";
import { searchName, TITLE_SLUG_MAX, titleSlug } from "../catalog/model";

/**
 * What a reseller tells us about one of its products that can tie it to a catalog game. IGDB has
 * no ids for resellers (GMG, 2Game), so the bridge is the Steam app id or IGDB id the reseller
 * lists, then the game's current title. Several hints for one product are pooled.
 */
export type { CatalogHint };

const BATCH = 500;
/** Longer merge chains are treated as broken and left unmapped. */
export const MAX_MERGE_HOPS = 32;

interface Row {
  key: string;
  game_id: string;
  name?: string;
}

async function rows(db: D1Database, sql: string, keys: string[]): Promise<Row[]> {
  const found: Row[] = [];
  for (let offset = 0; offset < keys.length; offset += BATCH) {
    const { results } = await db.prepare(sql).bind(JSON.stringify(keys.slice(offset, offset + BATCH))).all<Row>();
    found.push(...results);
  }
  return found;
}

// CROSS JOIN keeps the keys as the outer loop, so each key is one primary-key seek. D1 keeps no
// ANALYZE statistics, and with a plain JOIN SQLite walks every row of the provider (the literal
// PK prefix) and rescans the keys for each: ~76M rows read per 500-key batch on staging.
const idSql = (provider: "steam" | "igdb") => `SELECT ids.external_id AS key, ids.game_id AS game_id
  FROM json_each(?) AS keys
  CROSS JOIN game_external_ids AS ids ON ids.provider = '${provider}' AND ids.external_id = keys.value`;
export const STEAM_SQL = idSql("steam");
export const IGDB_SQL = idSql("igdb");
// Current title or current slug only: a renamed game keeps its old slug in game_slugs, and that
// old name may now belong to a different game. Merged records stay eligible (a store record
// merged into a differently named game still identifies it); every hit is resolved through
// merged_into before ambiguity is judged. Two indexed equality lookups:
// games_search_name_all (migration 0008) and the unique slug index.
export const NAME_SQL = `SELECT keys.value AS key, games.id AS game_id
  FROM json_each(?) AS keys
  JOIN games INDEXED BY games_search_name_all ON games.search_name = keys.value`;
export const SLUG_SQL = `SELECT keys.value AS key, games.id AS game_id, games.display_name AS name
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

/** Each game id to the game its merge chain ends at (absent: unknown id or broken chain). */
export async function terminals(db: D1Database, gameIds: Iterable<string>): Promise<Map<string, string>> {
  const found = await rows(db, TERMINAL_SQL, [...new Set(gameIds)]);
  return new Map(found.map((row) => [row.key, row.game_id]));
}

interface Matches {
  /** key → the canonical games it reaches. */
  games: Map<string, Set<string>>;
  /** Keys the catalog knows, including those whose merge chain never ends. */
  found: Set<string>;
}

async function matches(db: D1Database, sql: string, keys: string[], keep: (row: Row) => boolean = () => true): Promise<Matches> {
  const found = (await rows(db, sql, [...new Set(keys)])).filter(keep);
  const canonical = await terminals(db, found.map((row) => row.game_id));
  const games = new Map<string, Set<string>>();
  for (const row of found) {
    const game = canonical.get(row.game_id);
    if (game === undefined) continue;
    games.set(row.key, (games.get(row.key) ?? new Set()).add(game));
  }
  return { games, found: new Set(found.map((row) => row.key)) };
}

/**
 * The slug a catalog import gives this title: `game-…` is reserved, so imports store `title-game-…`.
 * Null when the title's slug is cut (TITLE_SLUG_MAX): a cut slug also names every longer title
 * sharing its start (a soundtrack or DLC of the game), so it identifies nothing.
 */
function catalogSlug(title: string): string | null {
  const slug = titleSlug(title);
  if (titleSlug(title, Infinity) !== slug) return null;
  return slug.startsWith("game-") ? `title-${slug}` : slug;
}

function only(games: Set<string>): string | undefined {
  return games.size === 1 ? [...games][0] : undefined;
}

/** Store ids for one provider's matches, so a Steam app id and an IGDB id never collide. */
function prefixed(prefix: string, found: Matches): Matches {
  return {
    games: new Map([...found.games].map(([key, games]) => [`${prefix}${key}`, games])),
    found: new Set([...found.found].map((key) => `${prefix}${key}`)),
  };
}

/**
 * Product id → catalog game id, for products whose evidence points at exactly one game. Id
 * evidence (Steam app ids, IGDB ids) decides when the catalog knows any of the product's ids;
 * conflicting ids, or one whose merge chain never ends, leave the product unmapped rather than
 * falling back to titles. The rest stay unmapped.
 */
export async function resolveCatalogGames(db: D1Database, hints: readonly CatalogHint[]): Promise<Map<string, string>> {
  const products = new Map<string, { ids: Set<string>; titles: Set<string>; exact: boolean }>();
  for (const hint of hints) {
    const product = products.get(hint.productId) ?? { ids: new Set(), titles: new Set(), exact: false };
    if (hint.exactTitle) product.exact = true;
    if (hint.steamAppId) product.ids.add(`steam:${hint.steamAppId}`);
    if (hint.igdbId) product.ids.add(`igdb:${hint.igdbId}`);
    if (hint.title && searchName(hint.title)) product.titles.add(hint.title);
    products.set(hint.productId, product);
  }
  const all = [...products.values()];
  const wanted = (prefix: string) => all.flatMap((product) => [...product.ids].filter((id) => id.startsWith(prefix)).map((id) => id.slice(prefix.length)));
  const steam = prefixed("steam:", await matches(db, STEAM_SQL, wanted("steam:")));
  const igdb = prefixed("igdb:", await matches(db, IGDB_SQL, wanted("igdb:")));
  const ids: Matches = { games: new Map([...steam.games, ...igdb.games]), found: new Set([...steam.found, ...igdb.found]) };
  // Any id the catalog knows is decisive, even when its merge chain is broken.
  const needTitles = all.filter((product) => ![...product.ids].some((id) => ids.found.has(id)));
  const titles = [...new Set(needTitles.flatMap((product) => [...product.titles]))];
  const byName = await matches(db, NAME_SQL, titles.map((title) => searchName(title)));
  // Titles like "大神" have no slug; they still match by name.
  // A catalog slug long enough to be cut (71-72 characters) counts only when the game's own whole
  // title makes it: a cut slug may belong to a longer title (a soundtrack owning the characters
  // it shares with its game). Shorter slugs are whole, also IGDB's own ("belmonts" for "Belmont’s").
  const bySlug = await matches(
    db,
    SLUG_SQL,
    titles.flatMap((title) => catalogSlug(title) || []),
    (row) => row.key.length < TITLE_SLUG_MAX - 1 || catalogSlug(row.name ?? "") === row.key,
  );
  const titleGames = (title: string, exact: boolean) => {
    if (exact) return [...(byName.games.get(searchName(title)) ?? [])];
    const slug = catalogSlug(title);
    return [...(byName.games.get(searchName(title)) ?? []), ...(slug ? (bySlug.games.get(slug) ?? []) : [])];
  };

  const mapped = new Map<string, string>();
  for (const [productId, product] of products) {
    const knownIds = [...product.ids].filter((id) => ids.found.has(id));
    if (knownIds.some((id) => !ids.games.has(id))) continue;
    const candidates = knownIds.length > 0
      ? new Set(knownIds.flatMap((id) => [...(ids.games.get(id) ?? [])]))
      : new Set([...product.titles].flatMap((title) => titleGames(title, product.exact)));
    const game = only(candidates);
    if (game !== undefined) mapped.set(productId, game);
  }
  return mapped;
}
