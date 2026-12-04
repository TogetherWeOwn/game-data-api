import type { CatalogHint, OfferMeta } from "../prices/types";
import { searchName, TITLE_SLUG_MAX, titleSlug } from "../catalog/model";
import { titleVariants, type VariantMethod } from "./title-variants";

/**
 * What a reseller tells us about one of its products that can tie it to a catalog game. IGDB has
 * no ids for resellers (GMG, 2Game), so the bridge is the Steam app id or IGDB id the reseller
 * lists, then the game's current title. Several hints for one product are pooled.
 */
export type { CatalogHint };

const BATCH = 500;
/** More same-name games than this are not worth a decision: the title says too little. */
export const MAX_CANDIDATES = 8;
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

// CROSS JOIN keeps the keys as the outer loop, so each key is one primary-key seek. Without table
// statistics, a plain JOIN let SQLite walk every row of the provider (the literal PK prefix) and
// rescan the keys for each: ~76M rows read per 500-key batch on staging.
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
 * The hint of a store whose titles are its only evidence: games and editions by title (an edition,
 * failing its own name, by its base game's); anything else is judged with no evidence, which drops
 * a link an earlier read made.
 */
export function titleHint(productId: string, meta: OfferMeta | undefined): CatalogHint | null {
  if (meta === undefined) return null;
  if ((meta.kind !== "game" && meta.kind !== "edition") || meta.title === undefined) return { productId };
  return { productId, title: meta.title, edition: meta.edition };
}

/** What the store sells on: same-name games that do not run there are not the product. */
export type Platform = "pc" | "mac";

const PLATFORM_NAMES: Record<Platform, string> = { pc: "PC (Microsoft Windows)", mac: "Mac" };

/** The platform a listing-linked store sells for. */
export function storePlatform(store: string): Platform {
  return store === "macgamestore" ? "mac" : "pc";
}

/** How a product's game was found. */
export type MatchMethod = "id" | "title" | VariantMethod | "platform" | "decision";

export interface Resolution {
  /** Product id → its one catalog game. */
  mapped: Map<string, { gameId: string; method: MatchMethod }>;
  /**
   * Products whose best evidence names 2..MAX_CANDIDATES games the platform does not separate:
   * left unmapped, listed for review with their candidates.
   */
  ambiguous: Map<string, { title: string; candidates: string[] }>;
}

const GAME_PLATFORMS_SQL = `SELECT games.id AS key, games.id AS game_id, games.display_source AS source,
    games.display_metadata->>'$.platforms' AS platforms
  FROM json_each(?) AS keys JOIN games ON games.id = keys.value`;

/**
 * Per candidate game, whether it runs on `platform`: null when its platforms are unknown (no IGDB
 * metadata, or an empty list). Store-only Steam and GOG records run on PC.
 */
async function onPlatform(db: D1Database, platform: Platform, gameIds: Iterable<string>): Promise<Map<string, boolean | null>> {
  const found = await rows(db, GAME_PLATFORMS_SQL, [...new Set(gameIds)]) as (Row & { source: string; platforms: string | null })[];
  const wanted = PLATFORM_NAMES[platform];
  return new Map(found.map((row) => {
    if (platform === "pc" && (row.source === "steam" || row.source === "gog")) return [row.game_id, true];
    let platforms: unknown = null;
    try {
      platforms = row.platforms === null ? null : JSON.parse(row.platforms);
    } catch {
      // Unreadable platforms are unknown.
    }
    return [row.game_id, Array.isArray(platforms) && platforms.length > 0 ? platforms.includes(wanted) : null];
  }));
}

/**
 * Product id → catalog game id, for products whose evidence points at exactly one game. Id
 * evidence (Steam app ids, IGDB ids) decides when the catalog knows any of the product's ids;
 * conflicting ids, or one whose merge chain never ends, leave the product unmapped rather than
 * falling back to titles. The rest stay unmapped.
 */
export async function resolveCatalogGames(db: D1Database, hints: readonly CatalogHint[], platform: Platform = "pc"): Promise<Map<string, string>> {
  const { mapped } = await resolveCatalogMatches(db, hints, platform);
  return new Map([...mapped].map(([productId, match]) => [productId, match.gameId]));
}

/**
 * resolveCatalogGames with how each product matched, and the products left ambiguous. Titles
 * only decide for products with no id the catalog knows:
 * 1. the title's own name (or slug, unless `exactTitle`);
 * 2. if that finds nothing, the title without marks and store tags, then without its edition
 *    (src/stores/title-variants.ts), by name only;
 * 3. when the first tier that finds anything finds several games whose platforms are all known,
 *    the one on `platform`.
 * Anything still naming more than one game stays unmapped.
 */
export async function resolveCatalogMatches(db: D1Database, hints: readonly CatalogHint[], platform: Platform = "pc"): Promise<Resolution> {
  const products = new Map<string, { ids: Set<string>; titles: Set<string>; exact: boolean; edition?: string }>();
  for (const hint of hints) {
    const product = products.get(hint.productId) ?? { ids: new Set(), titles: new Set(), exact: false };
    if (hint.exactTitle) product.exact = true;
    if (hint.steamAppId) product.ids.add(`steam:${hint.steamAppId}`);
    if (hint.igdbId) product.ids.add(`igdb:${hint.igdbId}`);
    if (hint.title && searchName(hint.title)) product.titles.add(hint.title);
    if (hint.edition) product.edition = hint.edition;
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
  // Exact-title products never use slugs.
  const slugTitles = [...new Set(needTitles.filter((product) => !product.exact).flatMap((product) => [...product.titles]))];
  const bySlug = await matches(
    db,
    SLUG_SQL,
    slugTitles.flatMap((title) => catalogSlug(title) || []),
    (row) => row.key.length < TITLE_SLUG_MAX - 1 || catalogSlug(row.name ?? "") === row.key,
  );
  const titleGames = (title: string, exact: boolean) => {
    if (exact) return [...(byName.games.get(searchName(title)) ?? [])];
    const slug = catalogSlug(title);
    return [...(byName.games.get(searchName(title)) ?? []), ...(slug ? (bySlug.games.get(slug) ?? []) : [])];
  };

  const resolution: Resolution = { mapped: new Map(), ambiguous: new Map() };
  // Title-only products their own titles left with no game, or with several.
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
    const candidates = new Set([...product.titles].flatMap((title) => titleGames(title, product.exact)));
    const game = only(candidates);
    if (game !== undefined) resolution.mapped.set(productId, { gameId: game, method: "title" });
    else if (candidates.size > 1) several.set(productId, { candidates, method: "title" });
    else if (product.titles.size > 0) unmatched.push(productId);
  }

  // Tier 2: cleaned titles, then edition bases, by name.
  const variants = new Map(unmatched.map((productId) => {
    const product = products.get(productId)!;
    return [productId, [...product.titles].flatMap((title) => titleVariants(title, product.edition))];
  }));
  const byVariant = await matches(db, NAME_SQL, [...variants.values()].flatMap((list) => list.map((variant) => variant.name)));
  for (const [productId, list] of variants) {
    for (const method of ["cleaned", "edition_base"] as const) {
      const candidates = new Set(list.filter((variant) => variant.method === method).flatMap((variant) => [...(byVariant.games.get(variant.name) ?? [])]));
      if (candidates.size === 0) continue;
      const game = only(candidates);
      if (game !== undefined) resolution.mapped.set(productId, { gameId: game, method });
      else several.set(productId, { candidates, method });
      break;
    }
  }

  // Tier 3: several games of that name; keep those on the store's platform.
  const open = [...several].filter(([, entry]) => entry.candidates.size <= MAX_CANDIDATES);
  const runs = await onPlatform(db, platform, open.flatMap(([, entry]) => [...entry.candidates]));
  for (const [productId, entry] of open) {
    // Only when every candidate's platforms are known: an empty IGDB record may be the very game.
    const known = [...entry.candidates].every((candidate) => typeof runs.get(candidate) === "boolean");
    const game = known ? only(new Set([...entry.candidates].filter((candidate) => runs.get(candidate) === true))) : undefined;
    if (game !== undefined) {
      resolution.mapped.set(productId, { gameId: game, method: "platform" });
      continue;
    }
    const title = [...products.get(productId)!.titles][0];
    resolution.ambiguous.set(productId, { title, candidates: [...entry.candidates].sort() });
  }
  return resolution;
}

/** A product's current review row, as listedStatement reads it. */
export interface ListedReview {
  external_id: string;
  title: string;
  candidates: string;
}

/** The review rows of `ids`, read in the same batch as the links they are judged with. */
export function listedStatement(db: D1Database, provider: string, ids: readonly string[]): D1PreparedStatement {
  return db
    .prepare("SELECT external_id, title, candidates FROM catalog_map_review WHERE provider = ?1 AND external_id IN (SELECT value FROM json_each(?2))")
    .bind(provider, JSON.stringify(ids));
}

/**
 * Keeps catalog_map_review in step with one judgement of `judged` products (all from one store):
 * ambiguous ones are listed with their candidates, the rest leave the list. Only rows that change
 * are written, so an unchanged judgement makes no statement. `listed` is what listedStatement
 * read. `at` is when each product's evidence was observed; an older judgement changes nothing a
 * newer one wrote. The list is advisory and never links anything: a delayed read may list a
 * product its newer read cleared, until the next sweep judges it again.
 */
export function reviewStatements(
  db: D1Database,
  provider: string,
  judged: readonly string[],
  ambiguous: Resolution["ambiguous"],
  at: (productId: string) => number,
  listed: readonly ListedReview[],
): D1PreparedStatement[] {
  const current = new Map(listed.map((row) => [row.external_id, row]));
  const upserts = [...ambiguous]
    .map(([id, entry]) => ({ id, title: entry.title, candidates: JSON.stringify(entry.candidates), at: at(id) }))
    .filter((entry) => current.get(entry.id)?.title !== entry.title || current.get(entry.id)?.candidates !== entry.candidates);
  const cleared = judged.filter((id) => !ambiguous.has(id) && current.has(id)).map((id) => ({ id, at: at(id) }));
  const statements: D1PreparedStatement[] = [];
  if (upserts.length > 0) {
    statements.push(db.prepare(
      `INSERT INTO catalog_map_review (provider, external_id, title, candidates, observed_at)
       SELECT ?1, value->>'id', value->>'title', value->>'candidates', value->>'at' FROM json_each(?2) WHERE true
       ON CONFLICT (provider, external_id) DO UPDATE SET title = excluded.title, candidates = excluded.candidates,
         observed_at = excluded.observed_at, decision = NULL, game_id = NULL, confidence = NULL, decided_at = NULL,
         decided_by = NULL, attempts = 0
       WHERE excluded.observed_at >= catalog_map_review.observed_at
         AND (catalog_map_review.title != excluded.title OR catalog_map_review.candidates != excluded.candidates)`,
    ).bind(provider, JSON.stringify(upserts)));
  }
  if (cleared.length > 0) {
    statements.push(db.prepare(
      `DELETE FROM catalog_map_review WHERE provider = ?1 AND external_id IN (SELECT value->>'id' FROM json_each(?2))
         AND observed_at <= (SELECT value->>'at' FROM json_each(?2) WHERE value->>'id' = catalog_map_review.external_id)`,
    ).bind(provider, JSON.stringify(cleared)));
  }
  return statements;
}

/**
 * Ambiguous products the decision job (src/catalog/mapdecide.ts) settled: an `applied` decision
 * for the same title and candidates the product still has maps it to the chosen game. The product
 * stays in `ambiguous`, so its review row (and decision) is kept. Mutates `resolution`.
 */
export async function applyDecisions(db: D1Database, provider: string, resolution: Resolution): Promise<void> {
  if (resolution.ambiguous.size === 0) return;
  const { results } = await db
    .prepare(
      `SELECT external_id, title, candidates, game_id FROM catalog_map_review
       WHERE provider = ?1 AND external_id IN (SELECT value FROM json_each(?2)) AND decision = 'applied'`,
    )
    .bind(provider, JSON.stringify([...resolution.ambiguous.keys()]))
    .all<{ external_id: string; title: string; candidates: string; game_id: string }>();
  for (const row of results) {
    const entry = resolution.ambiguous.get(row.external_id);
    if (entry === undefined || entry.title !== row.title || JSON.stringify(entry.candidates) !== row.candidates) continue;
    if (!entry.candidates.includes(row.game_id)) continue;
    resolution.mapped.set(row.external_id, { gameId: row.game_id, method: "decision" });
  }
}
