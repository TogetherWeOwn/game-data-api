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

async function rows(db: D1Database, sql: string, keys: unknown[]): Promise<{ key: string; game_id: string }[]> {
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
// old name may now belong to a different game.
const TITLE_SQL = `SELECT json_extract(keys.value, '$.key') AS key, games.id AS game_id
  FROM json_each(?) AS keys
  JOIN games ON games.search_name = json_extract(keys.value, '$.name') OR games.slug = json_extract(keys.value, '$.slug')`;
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

/** key → the set of canonical games it matched. */
async function matches(db: D1Database, sql: string, keys: unknown[]): Promise<Map<string, Set<string>>> {
  const found = await rows(db, sql, keys);
  const canonical = await terminals(db, found.map((row) => row.game_id));
  const byKey = new Map<string, Set<string>>();
  for (const row of found) {
    const game = canonical.get(row.game_id);
    if (game === undefined) continue;
    byKey.set(row.key, (byKey.get(row.key) ?? new Set()).add(game));
  }
  return byKey;
}

function only(games: Set<string>): string | undefined {
  return games.size === 1 ? [...games][0] : undefined;
}

/**
 * Product id → catalog game id, for products whose evidence points at exactly one game. Steam
 * evidence decides when there is any; conflicting Steam ids leave the product unmapped rather
 * than falling back to titles. The rest stay unmapped.
 */
export async function resolveCatalogGames(db: D1Database, hints: readonly CatalogHint[]): Promise<Map<string, string>> {
  const products = new Map<string, { steam: Set<string>; titles: Set<string> }>();
  for (const hint of hints) {
    const product = products.get(hint.productId) ?? { steam: new Set(), titles: new Set() };
    if (hint.steamAppId) product.steam.add(hint.steamAppId);
    if (hint.title && titleSlug(hint.title)) product.titles.add(hint.title);
    products.set(hint.productId, product);
  }
  const all = [...products.values()];
  const bySteam = await matches(db, STEAM_SQL, [...new Set(all.flatMap((product) => [...product.steam]))]);
  const steamGames = (product: { steam: Set<string> }) =>
    new Set([...product.steam].flatMap((id) => [...(bySteam.get(id) ?? [])]));
  const needTitles = all.filter((product) => steamGames(product).size === 0);
  const titles = [...new Set(needTitles.flatMap((product) => [...product.titles]))];
  const byTitle = await matches(
    db,
    TITLE_SQL,
    titles.map((title) => ({ key: title, name: searchName(title), slug: titleSlug(title) })),
  );

  const mapped = new Map<string, string>();
  for (const [productId, product] of products) {
    const fromSteam = steamGames(product);
    const game = fromSteam.size > 0
      ? only(fromSteam)
      : only(new Set([...product.titles].flatMap((title) => [...(byTitle.get(title) ?? [])])));
    if (game !== undefined) mapped.set(productId, game);
  }
  return mapped;
}
