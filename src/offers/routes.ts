import { isGameId } from "../catalog/model";
import { HttpError, readJsonObject } from "../http";
import { earliestPriceExpiry } from "../prices/read";
import { cachedRead, readParams } from "../read-cache";
import type { Route, RouteContext } from "../routes";
import { listDeals } from "./deals";
import {
  checkBatchOfferLimit,
  pricesForGames,
  resolveGameBatch,
  resolveGames,
  readBatchGameIds,
} from "./game";
import { ALL_REGIONS } from "./stores";

function parseRegion(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !ALL_REGIONS.has(value)) {
    throw new HttpError(400, "invalid_region", "region is not priced by any store");
  }
  return value;
}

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

async function batchGamePrices(c: RouteContext): Promise<Response> {
  const body = await readJsonObject(c.request);
  const requested = readBatchGameIds(body.ids);
  const region = parseRegion(body.region);
  if (region === null)
    throw new HttpError(400, "region_required", "region is required for a batch lookup");
  const now = Date.now();
  return cachedRead(c, ["game-price-batch", region, requested], now, () =>
    readGamePriceBatch(c, requested, region, now),
  );
}

async function readGamePriceBatch(
  c: RouteContext,
  requested: string[],
  region: string,
  now: number,
) {
  const { games, unique } = await resolveGameBatch(c.db, requested);
  const prices = await pricesForGames({ DB: c.db }, unique, region, now, false);
  const byGame = new Map(unique.map((game, index) => [game.id, prices[index]]));
  checkBatchOfferLimit(games, region, (id) => byGame.get(id)!.offers.length);
  return {
    body: {
      region,
      items: requested.map((id) => {
        const game = games.get(id);
        if (game !== undefined) return { id, prices: byGame.get(game.id)! };
        return { id, prices: null, error: isGameId(id) ? "game_not_found" : "invalid_game_id" };
      }),
    },
    expiresAt: earliestPriceExpiry(prices.flatMap((game) => game.offers)),
  };
}

const DEAL_PARAMS = [
  "store",
  "region",
  "currency",
  "min_discount",
  "max_price",
  "sort",
  "limit",
  "cursor",
] as const;

export async function deals(c: RouteContext): Promise<Response> {
  const now = Date.now();
  return cachedRead(c, ["deals", ...readParams(c.url, DEAL_PARAMS)], now, () =>
    listDeals({ DB: c.db }, c.url, now),
  );
}

export const offerRoutes: Route[] = [
  {
    method: "GET",
    pattern: "/v1/games/:id/prices",
    auth: "key",
    replicaRead: true,
    handler: gamePrices,
  },
  {
    method: "POST",
    pattern: "/v1/games/prices",
    auth: "key",
    replicaRead: true,
    handler: batchGamePrices,
  },
  { method: "GET", pattern: "/v1/deals", auth: "key", replicaRead: true, handler: deals },
];
