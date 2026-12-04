import { isGameId } from "../catalog/routes";
import { HttpError, readJsonObject } from "../http";
import { BATCH_IDS_MAX, earliestPriceExpiry } from "../prices/read";
import { cachedRead, readParams } from "../read-cache";
import type { Route, RouteContext } from "../routes";
import { listDeals } from "./deals";
import { pricesForGames, resolveGames, type ResolvedGame } from "./game";
import { adapterFor } from "../prices/engine";
import { ALL_REGIONS } from "./stores";

function parseRegion(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !ALL_REGIONS.has(value)) {
    throw new HttpError(400, "invalid_region", "region is not priced by any store");
  }
  return value;
}

/** GET /v1/games/{id}/prices[?region=] — every resellable store offer for one game. */
export async function gamePrices(c: RouteContext): Promise<Response> {
  const id = c.params.id.toLowerCase();
  if (!isGameId(id)) throw new HttpError(400, "invalid_game_id", "id must be a catalog game ID");
  const region = parseRegion(c.url.searchParams.get("region"));
  const now = Date.now();
  return cachedRead(c, ["game-prices", id, region], now, async () => {
    const game = (await resolveGames(c.db, [id])).get(id);
    if (game === undefined) throw new HttpError(404, "game_not_found", "Game not found");
    const [prices] = await pricesForGames({ DB: c.db }, [game], region, now);
    return { body: { data: { ...prices, region } }, expiresAt: earliestPriceExpiry(prices.offers) };
  });
}

/**
 * POST /v1/games/prices {"ids": [...], "region"} — the GET /v1/games/{id}/prices body for up to
 * BATCH_IDS_MAX distinct games in request order, with all-time lows only (12- and 3-month lows
 * are null: they need each offer's history; use the single-game route). An unknown or malformed id is an item with
 * `prices: null` and an `error` code. One request, one metered unit, like GET /v1/prices/{store}?ids=.
 */
/** Store offers one batch response may carry, aliases counted again: 30 per game for a full batch. */
export const BATCH_OFFERS_MAX = 3_000;

async function batchGamePrices(c: RouteContext): Promise<Response> {
  const body = await readJsonObject(c.request);
  if (!Array.isArray(body.ids) || !body.ids.every((id) => typeof id === "string")) {
    throw new HttpError(400, "ids_required", "ids must be an array of catalog game IDs");
  }
  const requested = [...new Set((body.ids as string[]).map((id) => id.trim().toLowerCase()))];
  if (requested.length === 0) throw new HttpError(400, "ids_required", "ids must list at least one game ID");
  if (requested.length > BATCH_IDS_MAX) {
    throw new HttpError(400, "too_many_ids", `ids accepts at most ${BATCH_IDS_MAX} distinct game IDs`);
  }
  // One region per call bounds the fan-out: 100 games x their stores, never x every region.
  const region = parseRegion(body.region);
  if (region === null) throw new HttpError(400, "region_required", "region is required for a batch lookup");
  const now = Date.now();
  return cachedRead(c, ["game-price-batch", region, requested], now, () => readGamePriceBatch(c, requested, region, now));
}

async function readGamePriceBatch(c: RouteContext, requested: string[], region: string, now: number) {
  const valid = requested.filter(isGameId);
  const games = valid.length === 0 ? new Map<string, ResolvedGame>() : await resolveGames(c.db, valid);
  // Aliases of one game (merged ids) are read once.
  const unique = [...new Map([...games.values()].map((game) => [game.id, game])).values()];
  // Counted per requested id: every alias repeats its game's offers in the response.
  const offerCount = valid.reduce((sum, id) => sum + (games.get(id)?.listings.filter(({ store }) =>
    adapterFor(store)?.regions.some((candidate) => candidate.code === region) === true).length ?? 0), 0);
  if (offerCount > BATCH_OFFERS_MAX) {
    throw new HttpError(400, "too_many_offers", `These games have more than ${BATCH_OFFERS_MAX} store offers in ${region}; split the lookup`);
  }
  // No history reads: a batch costs its current-price rows, whatever the offers' history length.
  const prices = await pricesForGames({ DB: c.db }, unique, region, now, false);
  const byGame = new Map(unique.map((game, index) => [game.id, prices[index]]));
  const byId = new Map(valid.flatMap((id) => {
    const game = games.get(id);
    return game === undefined ? [] : [[id, byGame.get(game.id)!] as const];
  }));
  return {
    body: {
      region,
      items: requested.map((id) => {
        const game = byId.get(id);
        if (game !== undefined) return { id, prices: game };
        return { id, prices: null, error: isGameId(id) ? "game_not_found" : "invalid_game_id" };
      }),
    },
    expiresAt: earliestPriceExpiry(prices.flatMap((game) => game.offers)),
  };
}

const DEAL_PARAMS = ["store", "region", "currency", "min_discount", "max_price", "sort", "limit", "cursor"] as const;

export async function deals(c: RouteContext): Promise<Response> {
  const now = Date.now();
  return cachedRead(c, ["deals", ...readParams(c.url, DEAL_PARAMS)], now, () => listDeals({ DB: c.db }, c.url, now));
}

export const offerRoutes: Route[] = [
  { method: "GET", pattern: "/v1/games/:id/prices", auth: "key", replicaRead: true, handler: gamePrices },
  { method: "POST", pattern: "/v1/games/prices", auth: "key", replicaRead: true, handler: batchGamePrices },
  { method: "GET", pattern: "/v1/deals", auth: "key", replicaRead: true, handler: deals },
];
