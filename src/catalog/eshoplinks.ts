import type { Offer } from "../prices/types";
import { gamePlatforms, namesOn, resolveCatalogMatches, titleHint } from "../stores/catalog-map";
import { ESHOP_TITLE_ID } from "./igdb";
import { publishCatalogLinks } from "./listing-links";
import type { LinkOutcome } from "./storelinks";

const CHUNK = 400;

const STATE_SQL = `SELECT keys.value AS id, link.game_id IS NOT NULL AS linked, judged.judged_at IS NOT NULL AS judged
  FROM json_each(?) AS keys
  LEFT JOIN game_external_ids AS link ON link.provider = 'eshop' AND link.external_id = keys.value
  LEFT JOIN reseller_link_judged AS judged ON judged.provider = 'eshop' AND judged.external_id = keys.value`;

const LINKED_SQL = `SELECT games.id, games.display_name AS name, games.display_metadata->>'$.platforms' AS platforms, (
    SELECT json_group_array(link.external_id)
    FROM game_external_ids AS link INDEXED BY game_external_ids_game
    WHERE link.provider = 'eshop' AND link.game_id IN (
      SELECT games.id UNION ALL SELECT former.id FROM games AS former WHERE former.merged_into = games.id
    )
  ) AS linked
  FROM json_each(?) AS keys CROSS JOIN games ON games.id = keys.value`;

const REFUSED_SQL = `SELECT external_id AS id, candidates->>'$[0]' AS game_id
  FROM catalog_map_review WHERE provider = 'eshop'`;

/**
 * Links eShop products to the Switch game that has their name. The eShop sells a game once per
 * console. When more products than that have its name, some are other games and the listing does not
 * say which, so none is linked. They can be on different pages, so a review keeps each refused one.
 */
export async function linkEshopProducts(
  db: D1Database,
  offers: readonly Offer[],
  at: number,
): Promise<LinkOutcome> {
  const outcome: LinkOutcome = { linked: 0, written: 0, unmatched: 0, unlinked: 0 };
  const products = new Map(
    offers.flatMap(({ productId, meta }) => {
      const hint = ESHOP_TITLE_ID.test(productId) ? titleHint(productId, meta) : null;
      return hint === null ? [] : [[productId, hint] as const];
    }),
  );
  const listed = [...products.keys()];
  for (let start = 0; start < listed.length; start += CHUNK) {
    const chunk = listed.slice(start, start + CHUNK);
    const { results: states } = await db
      .prepare(STATE_SQL)
      .bind(JSON.stringify(chunk))
      .all<{ id: string; linked: 0 | 1; judged: 0 | 1 }>();
    // IGDB made the links that have no judgement, and a title does not outweigh IGDB.
    const open = states.filter(({ linked, judged }) => !linked || judged);
    const { mapped } = await resolveCatalogMatches(
      db,
      open.map(({ id }) => products.get(id)!),
      "switch",
    );
    const claims = await readClaims(
      db,
      [...mapped.values()].map(({ gameId }) => gameId),
    );
    for (const [id, { gameId }] of mapped) claims.get(gameId)!.products.add(id);

    const resolution = {
      mapped,
      ambiguous: new Map<string, { title: string; candidates: string[] }>(),
    };
    for (const [id, { gameId }] of [...mapped]) {
      const { name, consoles, products: claimed, linked } = claims.get(gameId)!;
      if (claimed.size <= consoles) continue;
      for (const refused of [id, ...linked]) {
        mapped.delete(refused);
        resolution.ambiguous.set(refused, { title: name, candidates: [gameId] });
      }
    }
    const judged = open.filter((state) => state.judged).map(({ id }) => id);
    const ids = [...new Set([...judged, ...mapped.keys(), ...resolution.ambiguous.keys()])];
    const result = await publishCatalogLinks(db, "eshop", ids, resolution, () => at);
    const linked = result.linked + states.length - open.length;
    outcome.linked += linked;
    outcome.written += result.written;
    outcome.unmatched += chunk.length - linked;
    outcome.unlinked += result.unlinked;
  }
  return outcome;
}

interface Claims {
  name: string;
  consoles: number;
  /** Every product that has the name of the game, also those that were refused for it. */
  products: Set<string>;
  linked: string[];
}

async function readClaims(db: D1Database, gameIds: string[]): Promise<Map<string, Claims>> {
  const [games, refused] = await db.batch<{
    id: string;
    name: string;
    platforms: string | null;
    linked: string;
    game_id: string;
  }>([db.prepare(LINKED_SQL).bind(JSON.stringify([...new Set(gameIds)])), db.prepare(REFUSED_SQL)]);
  const claims = new Map(
    games.results.map(({ id, name, platforms, linked }) => {
      const own = JSON.parse(linked) as string[];
      const consoles = namesOn("switch", gamePlatforms(platforms)).length;
      return [id, { name, consoles, products: new Set(own), linked: own }] as const;
    }),
  );
  for (const { id, game_id } of refused.results) claims.get(game_id)?.products.add(id);
  return claims;
}
