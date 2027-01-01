import type { D1Reader } from "../env";
import { isIgdbImageId } from "../images/model";
import { MAX_MERGE_HOPS } from "../stores/catalog-map";
import { canonicalGameId } from "./canonical-game";
import {
  externalKey,
  LISTING_LINKED_PROVIDERS,
  normalizeExternalId,
  searchName,
  titleSlug,
  type ExternalId,
  type IgdbGame,
  type Provider,
  type StoreGame,
  type StoreSource,
} from "./model";
import { derivedPsnLink, psnCatalogStatements } from "./psnlinks";
import { retainXbox360Mappings, xbox360Mappings } from "./xbox360-mappings";

interface Game {
  id: string;
  slug: string;
  display_name: string;
  search_name: string;
  display_source: StoreSource | "igdb";
  display_metadata: string | null;
  igdb_metadata_at?: number | null;
  merged_into: string | null;
}

interface Link extends ExternalId {
  game_id: string;
  store_game_id: string | null;
}

const LINK_BATCH_SIZE = 500;
const keyRows = `SELECT json_extract(value, '$.provider') AS provider,
  json_extract(value, '$.external_id') AS external_id FROM json_each(?)`;

async function readLinks(db: D1Database, ids: ExternalId[]): Promise<Map<string, Link>> {
  const links = new Map<string, Link>();
  for (let offset = 0; offset < ids.length; offset += LINK_BATCH_SIZE) {
    const { results } = await db
      .prepare(`
      SELECT ids.* FROM (${keyRows}) AS keys
      JOIN game_external_ids AS ids USING (provider, external_id)
      WHERE NOT (${derivedPsnLink})
    `)
      .bind(JSON.stringify(ids.slice(offset, offset + LINK_BATCH_SIZE)))
      .all<Link>();
    for (const link of results) links.set(externalKey(link), link);
  }
  return links;
}

/** The eShop products that a title, not IGDB, was last matched for. */
async function readTitleJudged(db: D1Database, ids: ExternalId[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { results } = await db
    .prepare(`
    SELECT judged.external_id FROM json_each(?) AS keys
    CROSS JOIN reseller_link_judged AS judged ON judged.provider = 'eshop' AND judged.external_id = keys.value
  `)
    .bind(JSON.stringify(ids.map(({ external_id }) => external_id)))
    .all<{ external_id: string }>();
  return new Set(results.map(({ external_id }) => externalKey({ provider: "eshop", external_id })));
}

export async function resolveExternalGameId(
  db: D1Database,
  provider: Provider,
  input: string | number,
): Promise<string | null> {
  const id = normalizeExternalId(provider, input);
  if (!id) return null;
  return db
    .prepare("SELECT game_id FROM game_external_ids WHERE provider = ? AND external_id = ?")
    .bind(provider, id)
    .first<string>("game_id");
}

async function readGames(db: D1Database, ids: string[]): Promise<Map<string, Game>> {
  const { results } = await db
    .prepare("SELECT * FROM games WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(ids))
    .all<Game>();
  return new Map(results.map((game) => [game.id, game]));
}

function slugCandidate(name: string): string {
  const slug = titleSlug(name);
  return slug.startsWith("game-") ? `title-${slug}` : slug;
}

async function slugRegistry(db: D1Database, names: string[]) {
  const candidates = [...new Set(names.map(slugCandidate).filter(Boolean))];
  const { results } = await db
    .prepare("SELECT slug, game_id FROM game_slugs WHERE slug IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(candidates))
    .all<{ slug: string; game_id: string }>();
  const owners = new Map(results.map((row) => [row.slug, row.game_id]));
  return (name: string, id: string) => {
    const proposed = slugCandidate(name);
    if (!proposed || (owners.has(proposed) && owners.get(proposed) !== id)) return `game-${id}`;
    owners.set(proposed, id);
    return proposed;
  };
}

interface Changes {
  games: Game[];
  links: Map<string, Link | ExternalId>;
  aliases: Map<string, string | null>;
  imageIds?: Set<string>;
}

export interface CatalogCheckpoint {
  guard?: D1PreparedStatement;
  progress?: D1PreparedStatement[];
  recordChanges?: (changed: number) => D1PreparedStatement;
  storeHash?: (hasConflicts: boolean) => D1PreparedStatement;
}

function writeLinks(
  db: D1Database,
  links: Link[],
  onConflict: "preserve" | "replace",
): D1PreparedStatement {
  const conflict =
    onConflict === "preserve"
      ? "DO NOTHING"
      : `DO UPDATE SET
    game_id=excluded.game_id, store_game_id=excluded.store_game_id, psn_derived=0
    WHERE game_external_ids.psn_derived = 1 OR game_external_ids.game_id IS NOT excluded.game_id OR game_external_ids.store_game_id IS NOT excluded.store_game_id`;
  return db
    .prepare(`
    INSERT INTO game_external_ids (provider, external_id, game_id, store_game_id)
    SELECT value->>'provider', value->>'external_id', value->>'game_id', value->>'store_game_id'
    FROM json_each(?) WHERE true
    ON CONFLICT(provider, external_id) ${conflict}
  `)
    .bind(JSON.stringify(links));
}

async function writeChanges(
  db: D1Database,
  changes: Changes,
  checkpoint: CatalogCheckpoint,
  hasConflicts = false,
): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  if (checkpoint.guard) statements.push(checkpoint.guard);
  if (changes.games.length > 0) {
    const games = JSON.stringify(changes.games);
    statements.push(
      db
        .prepare(`
      INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata, merged_into, igdb_metadata_at)
      SELECT value->>'id', value->>'slug', value->>'display_name', value->>'search_name',
        value->>'display_source', value->>'display_metadata', value->>'merged_into', value->>'igdb_metadata_at'
      FROM json_each(?) WHERE true
      ON CONFLICT(id) DO UPDATE SET slug=excluded.slug, display_name=excluded.display_name,
        search_name=excluded.search_name, display_metadata=excluded.display_metadata,
        igdb_metadata_at=excluded.igdb_metadata_at
      WHERE games.slug IS NOT excluded.slug OR games.display_name IS NOT excluded.display_name
        OR games.search_name IS NOT excluded.search_name OR games.display_metadata IS NOT excluded.display_metadata
    `)
        .bind(games),
      db
        .prepare(`
      INSERT INTO game_slugs (slug, game_id)
      SELECT value->>'slug', value->>'id' FROM json_each(?) AS game
      WHERE NOT EXISTS (SELECT 1 FROM game_slugs WHERE slug = game.value->>'slug')
      ON CONFLICT(slug) DO NOTHING
    `)
        .bind(games),
    );
  }

  if (changes.imageIds?.size) {
    statements.push(
      db
        .prepare(`
      INSERT INTO catalog_image_ids (image_id)
      SELECT value FROM json_each(?) AS image
      WHERE NOT EXISTS (SELECT 1 FROM catalog_image_ids WHERE image_id = image.value)
    `)
        .bind(JSON.stringify([...changes.imageIds])),
    );
  }

  if (changes.aliases.size > 0) {
    statements.push(
      db
        .prepare(`
      UPDATE games AS game SET merged_into = alias.value->>1
      FROM json_each(?) AS alias WHERE game.id = alias.value->>0 AND game.merged_into IS NOT alias.value->>1
    `)
        .bind(JSON.stringify([...changes.aliases])),
    );
  }

  const links: Link[] = [];
  const deleted: ExternalId[] = [];
  for (const link of changes.links.values()) {
    if ("game_id" in link) links.push(link);
    else deleted.push(link);
  }
  for (let offset = 0; offset < links.length; offset += LINK_BATCH_SIZE) {
    const batch = links.slice(offset, offset + LINK_BATCH_SIZE);
    statements.push(writeLinks(db, batch, "replace"));
  }
  for (let offset = 0; offset < deleted.length; offset += LINK_BATCH_SIZE) {
    const batch = deleted.slice(offset, offset + LINK_BATCH_SIZE);
    statements.push(
      db
        .prepare(`
      DELETE FROM game_external_ids WHERE (provider, external_id) IN (${keyRows})
    `)
        .bind(JSON.stringify(batch)),
    );
  }
  statements.push(...(checkpoint.progress ?? []));
  if (checkpoint.recordChanges) statements.push(checkpoint.recordChanges(changes.games.length));
  if (checkpoint.storeHash) statements.push(checkpoint.storeHash(hasConflicts));
  if (statements.length > 0) await db.batch(statements);
}

export async function importStoreGames(
  db: D1Database,
  provider: StoreSource,
  rows: StoreGame[],
  checkpoint: CatalogCheckpoint = {},
): Promise<void> {
  const links = await readLinks(
    db,
    rows.map(({ external_id }) => ({ provider, external_id })),
  );
  const existing = await readGames(
    db,
    [...links.values()].flatMap((link) => link.store_game_id ?? []),
  );
  const chooseSlug = await slugRegistry(
    db,
    rows.map((row) => row.name),
  );
  const changes: Changes = { games: [], links: new Map(), aliases: new Map() };

  for (const { external_id, name } of rows) {
    const key = externalKey({ provider, external_id });
    const link = links.get(key);
    const game = link?.store_game_id ? existing.get(link.store_game_id) : undefined;
    if (game?.display_name === name) continue;
    const id = game?.id ?? crypto.randomUUID();
    const slug =
      game && slugCandidate(game.display_name) === slugCandidate(name)
        ? game.slug
        : chooseSlug(name, id);
    changes.games.push({
      id,
      slug,
      display_name: name,
      search_name: searchName(name),
      display_source: provider,
      display_metadata: null,
      merged_into: game ? game.merged_into : (link?.game_id ?? null),
    });
    if (!game)
      changes.links.set(key, {
        provider,
        external_id,
        game_id: link?.game_id ?? id,
        store_game_id: id,
      });
  }

  await writeChanges(db, changes, checkpoint);
}

export async function publishXbox360Mappings(
  db: D1Database,
  guard: D1PreparedStatement,
): Promise<void> {
  const links = await readLinks(
    db,
    xbox360Mappings.flatMap(({ igdbId, productId, legacyIds }) => [
      { provider: "igdb", external_id: igdbId },
      ...[productId, ...legacyIds].map((external_id) => ({
        provider: "xbox" as const,
        external_id,
      })),
    ]),
  );
  const additions: Link[] = [];
  for (const { igdbId, productId, legacyIds } of xbox360Mappings) {
    const gameId = links.get(`igdb:${igdbId}`)?.game_id;
    const key = `xbox:${productId}`;
    if (
      gameId &&
      !links.has(key) &&
      legacyIds.every((id) => links.get(`xbox:${id}`)?.game_id === gameId)
    ) {
      additions.push({
        provider: "xbox",
        external_id: productId,
        game_id: gameId,
        store_game_id: null,
      });
    }
  }
  if (additions.length > 0) {
    await db.batch([guard, writeLinks(db, additions, "preserve")]);
  }
}

function sameMetadata(
  current: IgdbGame["metadata"] | null | undefined,
  incoming: IgdbGame["metadata"],
): boolean {
  const keys = Object.keys(incoming) as (keyof IgdbGame["metadata"])[];
  return (
    current != null &&
    Object.keys(current).length === keys.length &&
    keys.every((key) => JSON.stringify(current[key]) === JSON.stringify(incoming[key]))
  );
}

export async function importIgdbGames(
  db: D1Database,
  rows: IgdbGame[],
  checkpoint: CatalogCheckpoint = {},
  { observedAt, metadataOnly = false }: { observedAt?: number; metadataOnly?: boolean } = {},
): Promise<void> {
  const ids = rows.map(({ external_id }) => ({ provider: "igdb" as const, external_id }));
  const links = await readLinks(
    db,
    metadataOnly ? ids : [...ids, ...rows.flatMap((game) => game.external_ids)],
  );
  const canonicalIds = ids.flatMap((id) => links.get(externalKey(id))?.game_id ?? []);
  const existing = await readGames(db, canonicalIds);
  const previous = metadataOnly
    ? []
    : (
        await db
          .prepare(`
    SELECT * FROM game_external_ids
    WHERE game_id IN (SELECT value FROM json_each(?)) AND provider <> 'igdb'
      AND provider NOT IN (SELECT value FROM json_each(?))
      AND NOT (${derivedPsnLink})
      AND NOT (provider = 'eshop' AND EXISTS (
        SELECT 1 FROM reseller_link_judged AS judged
        WHERE judged.provider = 'eshop' AND judged.external_id = game_external_ids.external_id
      ))
  `)
          .bind(JSON.stringify(canonicalIds), JSON.stringify(LISTING_LINKED_PROVIDERS))
          .all<Link>()
      ).results;
  const previousByGame = Map.groupBy(previous, (link) => link.game_id);
  const eshopIds = metadataOnly
    ? []
    : rows.flatMap((game) => game.external_ids.filter(({ provider }) => provider === "eshop"));
  const madeByTitle = await readTitleJudged(db, eshopIds);

  const imageIds = new Set<string>();
  const changes: Changes = { games: [], links: new Map(), aliases: new Map(), imageIds };
  const page = rows.map((row) => {
    const identity = { provider: "igdb" as const, external_id: row.external_id };
    const gameId = links.get(externalKey(identity))?.game_id ?? crypto.randomUUID();
    const game = existing.get(gameId);
    const storedMetadata = game?.display_metadata;
    const readPreviousMetadata = () =>
      storedMetadata ? (JSON.parse(storedMetadata) as IgdbGame["metadata"] | null) : null;
    const previousMetadata = metadataOnly ? readPreviousMetadata() : undefined;
    const metadata = metadataOnly ? { ...previousMetadata, ...row.metadata } : row.metadata;
    const serialized = JSON.stringify(metadata);
    const freshEnough = !metadataOnly || (observedAt ?? 0) >= (game?.igdb_metadata_at ?? 0);
    if (
      freshEnough &&
      (game?.display_name !== row.name ||
        (storedMetadata !== serialized &&
          !sameMetadata(metadataOnly ? previousMetadata : readPreviousMetadata(), metadata)))
    ) {
      const { cover_image_id, screenshot_image_ids } = row.metadata;
      if (isIgdbImageId(cover_image_id)) imageIds.add(cover_image_id);
      for (const id of screenshot_image_ids ?? []) {
        if (isIgdbImageId(id)) imageIds.add(id);
      }
      changes.games.push({
        id: gameId,
        slug: game?.slug ?? `game-${gameId}`,
        display_name: row.name,
        search_name: searchName(row.name),
        display_source: "igdb",
        display_metadata: serialized,
        merged_into: null,
        igdb_metadata_at: observedAt,
      });
    }
    if (!game)
      changes.links.set(externalKey(identity), {
        ...identity,
        game_id: gameId,
        store_game_id: null,
      });

    const desired = new Set(row.external_ids.map(externalKey));
    retainXbox360Mappings(row, desired);
    for (const old of previousByGame.get(gameId) ?? []) {
      const key = externalKey(old);
      if (desired.has(key)) continue;
      if (old.store_game_id) {
        const restored = { ...old, game_id: old.store_game_id };
        changes.links.set(key, restored);
        changes.aliases.set(old.store_game_id, null);
        links.set(key, restored);
      } else {
        changes.links.set(key, { provider: old.provider, external_id: old.external_id });
        links.delete(key);
      }
    }
    return { gameId, ids: metadataOnly ? [] : row.external_ids };
  });

  let hasConflicts = false;
  const pcConflicts: (ExternalId & { game_id: string })[] = [];
  for (const { gameId, ids } of page) {
    for (const mapping of ids) {
      const key = externalKey(mapping);
      const current = links.get(key);
      // The first game that IGDB gives the product takes it from the title. A second one is a conflict.
      const byTitle = madeByTitle.delete(key);
      if (current?.game_id === gameId) continue;
      if (current && !byTitle && current.game_id !== current.store_game_id) {
        hasConflicts = true;
        if (["steam", "gog", "epic"].includes(mapping.provider))
          pcConflicts.push({ ...mapping, game_id: gameId });
        continue;
      }
      const link = { ...mapping, game_id: gameId, store_game_id: current?.store_game_id ?? null };
      if (link.store_game_id) changes.aliases.set(link.store_game_id, gameId);
      changes.links.set(key, link);
      links.set(key, link);
    }
  }

  if (!metadataOnly && page.length > 0) {
    const conflicts = JSON.stringify(pcConflicts);
    const appStoreClaims = JSON.stringify(
      page.map(({ gameId }, index) => ({
        gameId,
        appIds: rows[index].app_store_ids ?? [],
      })),
    );
    checkpoint = {
      ...checkpoint,
      progress: [
        // Only a full import of the claimant can withdraw its claim. The owner
        // may be on a different page, or skipped because its hash is unchanged.
        db
          .prepare(`DELETE FROM pc_store_conflicts
            WHERE game_id IN (SELECT value FROM json_each(?))
              AND (game_id, provider, external_id) NOT IN (
                SELECT value->>'game_id', value->>'provider', value->>'external_id' FROM json_each(?)
              )`)
          .bind(JSON.stringify(canonicalIds), conflicts),
        ...(pcConflicts.length
          ? [
              db
                .prepare(`INSERT OR IGNORE INTO pc_store_conflicts (game_id, provider, external_id)
            SELECT value->>'game_id', value->>'provider', value->>'external_id' FROM json_each(?)`)
                .bind(conflicts),
            ]
          : []),
        db
          .prepare(`DELETE FROM app_store_game_ids WHERE game_id IN (SELECT value->>'gameId' FROM json_each(?1))
        AND (game_id, app_id) NOT IN (
          SELECT incoming.value->>'gameId', app.value FROM json_each(?1) AS incoming
          CROSS JOIN json_each(incoming.value, '$.appIds') AS app
        )`)
          .bind(appStoreClaims),
        db
          .prepare(`INSERT INTO app_store_game_ids (game_id, app_id)
        SELECT incoming.value->>'gameId', app.value FROM json_each(?) AS incoming
        CROSS JOIN json_each(incoming.value, '$.appIds') AS app
        WHERE NOT EXISTS (SELECT 1 FROM app_store_game_ids
          WHERE game_id = incoming.value->>'gameId' AND app_id = app.value)
        ON CONFLICT(game_id, app_id) DO NOTHING`)
          .bind(appStoreClaims),
        ...(checkpoint.progress ?? []),
      ],
    };
  }
  if (eshopIds.length > 0) {
    // From here on IGDB decides about these products, so a link it drops later has to go.
    const claimed = JSON.stringify(eshopIds.map(({ external_id }) => external_id));
    // Keep refusals as evidence for twins even if IGDB later withdraws this ID.
    const forget = db
      .prepare(`DELETE FROM reseller_link_judged
        WHERE provider = 'eshop' AND external_id IN (SELECT value FROM json_each(?))`)
      .bind(claimed);
    checkpoint = { ...checkpoint, progress: [forget, ...(checkpoint.progress ?? [])] };
  }
  const recheck = metadataOnly
    ? changes.games.flatMap(({ id }) => (existing.has(id) ? [id] : []))
    : canonicalIds;
  const psn = await psnCatalogStatements(db, page, recheck, metadataOnly, previous);
  if (psn.length)
    checkpoint = { ...checkpoint, progress: [...psn, ...(checkpoint.progress ?? [])] };
  await writeChanges(db, changes, checkpoint, hasConflicts);
}

export type Selector = { id: string } | { slug: string } | ExternalId;
export type CatalogGame = Game & { mappings: ExternalId[] };

export function readGameMetadata(game: CatalogGame): IgdbGame["metadata"] | null {
  return game.display_metadata === null
    ? null
    : (JSON.parse(game.display_metadata) as IgdbGame["metadata"]);
}

type GameResult = Game & { external_ids_json: string };
const withMappings = `canonical.*,
  (SELECT json_group_array(json_object('provider', provider, 'external_id', external_id))
    FROM (
      SELECT provider, external_id FROM game_external_ids
      WHERE game_id = canonical.id
        OR game_id IN (
          WITH RECURSIVE aliases(id, hops) AS (
            SELECT id, 1 FROM games WHERE merged_into = canonical.id
            UNION ALL
            SELECT games.id, aliases.hops + 1 FROM aliases
            CROSS JOIN games ON games.merged_into = aliases.id
            WHERE aliases.hops < ${MAX_MERGE_HOPS}
          )
          SELECT id FROM aliases
        )
      ORDER BY provider, external_id
    )
  ) AS external_ids_json`;

function decodeGame({ external_ids_json, ...game }: GameResult): CatalogGame {
  delete game.igdb_metadata_at;
  return { ...game, mappings: JSON.parse(external_ids_json) as ExternalId[] };
}

export async function getGame(db: D1Reader, selector: Selector): Promise<CatalogGame | null> {
  let statement: D1PreparedStatement;
  if ("id" in selector) {
    statement = db
      .prepare(`
      SELECT ${withMappings} FROM games AS identity
      JOIN games AS canonical ON canonical.id = ${canonicalGameId}
      WHERE identity.id = ?
    `)
      .bind(selector.id);
  } else if ("slug" in selector) {
    statement = db
      .prepare(`
      SELECT ${withMappings} FROM game_slugs AS slugs JOIN games AS identity ON identity.id = slugs.game_id
      JOIN games AS canonical ON canonical.id = ${canonicalGameId}
      WHERE slugs.slug = ?
    `)
      .bind(selector.slug);
  } else {
    statement = db
      .prepare(`
      SELECT ${withMappings} FROM game_external_ids AS ids JOIN games AS identity ON identity.id = ids.game_id
      JOIN games AS canonical ON canonical.id = ${canonicalGameId}
      WHERE ids.provider = ? AND ids.external_id = ?
    `)
      .bind(selector.provider, selector.external_id);
  }
  const game = await statement.first<GameResult>();
  return game ? decodeGame(game) : null;
}

export async function getGamesByExternalIds(
  db: D1Reader,
  inputs: ExternalId[],
): Promise<Map<string, CatalogGame>> {
  const ids = [...new Map(inputs.map((id) => [externalKey(id), id])).values()];
  const { results } = await db
    .prepare(`
    WITH matches AS (
      SELECT ${canonicalGameId} AS canonical_id,
        json_group_array(json_object('provider', ids.provider, 'external_id', ids.external_id)) AS matched_ids_json
      FROM (${keyRows}) AS keys
      CROSS JOIN game_external_ids AS ids ON ids.provider = keys.provider AND ids.external_id = keys.external_id
      CROSS JOIN games AS identity ON identity.id = ids.game_id
      GROUP BY canonical_id
    )
    SELECT ${withMappings}, matches.matched_ids_json FROM matches
    CROSS JOIN games AS canonical ON canonical.id = matches.canonical_id
  `)
    .bind(JSON.stringify(ids))
    .all<GameResult & { matched_ids_json: string }>();
  const games = new Map<string, CatalogGame>();
  for (const { matched_ids_json, ...row } of results) {
    const game = decodeGame(row);
    for (const id of JSON.parse(matched_ids_json) as ExternalId[]) games.set(externalKey(id), game);
  }
  return games;
}

function afterPrefix(prefix: string): string | null {
  const characters = Array.from(prefix);
  while (characters.length > 0) {
    const last = characters.pop()!.codePointAt(0)!;
    if (last < 0x10ffff)
      return characters.join("") + String.fromCodePoint(last === 0xd7ff ? 0xe000 : last + 1);
  }
  return null;
}

export async function searchGames(
  db: D1Reader,
  query: string,
  limit: number,
): Promise<CatalogGame[]> {
  const name = searchName(query);
  const prefix = name.replace(/[\\_%]/g, "\\$&") + "%";
  // Explicit bounds seek the existing NOCASE index even when D1 plans a bound LIKE as a scan.
  // LIKE stops at NUL, so bound only its literal prefix.
  const lower = name.split("\0", 1)[0];
  const upper = afterPrefix(lower);
  const { results } = await db
    .prepare(`
    SELECT ${withMappings} FROM games AS canonical
    WHERE merged_into IS NULL AND search_name >= ?1 ${upper === null ? "" : "AND search_name < ?4"}
      AND search_name LIKE ?2 ESCAPE '\\'
    ORDER BY search_name, id LIMIT ?3
  `)
    .bind(lower, prefix, limit, ...(upper === null ? [] : [upper]))
    .all<GameResult>();
  return results.map(decodeGame);
}
