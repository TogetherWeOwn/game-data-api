import { titleSlug } from "../catalog/model";

/**
 * What a reseller tells us about one of its products that can tie it to a catalog game. IGDB has
 * no ids for resellers (GMG, 2Game), so the bridge is the Steam app id the reseller lists, then
 * an exact title-slug match.
 */
export interface CatalogHint {
  productId: string;
  steamAppId?: string;
  /** A title or slug; compared after the catalog's own slugging. */
  title?: string;
}

const BATCH = 500;

async function lookup(db: D1Database, sql: string, keys: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const unique = [...new Set(keys)];
  for (let offset = 0; offset < unique.length; offset += BATCH) {
    const { results } = await db.prepare(sql).bind(JSON.stringify(unique.slice(offset, offset + BATCH))).all<{ key: string; game_id: string }>();
    for (const row of results) found.set(row.key, row.game_id);
  }
  return found;
}

// A merged game answers for the game it was merged into.
const STEAM_SQL = `SELECT ids.external_id AS key, COALESCE(games.merged_into, games.id) AS game_id
  FROM json_each(?) AS keys
  JOIN game_external_ids AS ids ON ids.provider = 'steam' AND ids.external_id = keys.value
  JOIN games ON games.id = ids.game_id`;
const SLUG_SQL = `SELECT slugs.slug AS key, COALESCE(games.merged_into, games.id) AS game_id
  FROM json_each(?) AS keys
  JOIN game_slugs AS slugs ON slugs.slug = keys.value
  JOIN games ON games.id = slugs.game_id`;

/** Product id → catalog game id, for the products that match; the rest stay unmapped. */
export async function resolveCatalogGames(db: D1Database, hints: readonly CatalogHint[]): Promise<Map<string, string>> {
  const bySteam = await lookup(db, STEAM_SQL, hints.flatMap((hint) => (hint.steamAppId ? [hint.steamAppId] : [])));
  const slugOf = (hint: CatalogHint) => (hint.title ? titleSlug(hint.title) : "");
  const bySlug = await lookup(
    db,
    SLUG_SQL,
    hints.filter((hint) => !(hint.steamAppId && bySteam.has(hint.steamAppId))).map(slugOf).filter(Boolean),
  );
  const mapped = new Map<string, string>();
  for (const hint of hints) {
    const game = (hint.steamAppId ? bySteam.get(hint.steamAppId) : undefined) ?? bySlug.get(slugOf(hint));
    if (game !== undefined) mapped.set(hint.productId, game);
  }
  return mapped;
}
