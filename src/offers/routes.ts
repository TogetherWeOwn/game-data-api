import { isGameId } from "../catalog/routes";
import { HttpError, json } from "../http";
import type { Route, RouteContext } from "../routes";
import { cached, cacheKey } from "./cache";
import { pricesForGames, resolveGames } from "./game";
import { ALL_REGIONS } from "./stores";

function parseRegion(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !ALL_REGIONS.has(value)) {
    throw new HttpError(400, "invalid_region", "region is not priced by any store");
  }
  return value;
}

/** GET /v1/games/{id}/prices[?region=] — every resellable store offer for one game. */
async function gamePrices(c: RouteContext): Promise<Response> {
  const id = c.params.id.toLowerCase();
  if (!isGameId(id)) throw new HttpError(400, "invalid_game_id", "id must be a catalog game ID");
  const region = parseRegion(c.url.searchParams.get("region"));
  const now = Date.now();
  const body = await cached(cacheKey(`/v1/games/${id}/prices`, new URLSearchParams(region === null ? {} : { region })), now, async () => {
    const game = (await resolveGames(c.env.DB, [id])).get(id);
    if (game === undefined) throw new HttpError(404, "game_not_found", "Game not found");
    const [prices] = await pricesForGames(c.env, [game], region, now);
    return { data: { ...prices, region } };
  });
  return json(body);
}

export const offerRoutes: Route[] = [
  { method: "GET", pattern: "/v1/games/:id/prices", auth: "key", handler: gamePrices },
];
