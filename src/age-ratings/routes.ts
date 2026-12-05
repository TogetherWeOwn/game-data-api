import { isGameId } from "../catalog/routes";
import { HttpError, json } from "../http";
import type { Route, RouteContext } from "../routes";
import { ratingTarget, ratingView, requestRatings } from "./repository";

async function ageRatings(c: RouteContext): Promise<Response> {
  const gameId = c.params.id.toLowerCase();
  if (!isGameId(gameId)) throw new HttpError(400, "invalid_game_id", "id must be a catalog game ID");
  const target = await ratingTarget(c.env.DB, gameId);
  if (target === null) throw new HttpError(404, "game_not_found", "Use the current catalog game ID");
  const now = Date.now();
  if (target && c.request.method === "POST") await requestRatings(c.env.DB, gameId, target, now);
  return json(await ratingView(c.env.DB, gameId, target, now));
}

export const ageRatingRoutes: Route[] = (["GET", "POST"] as const).map((method) => ({
  method, pattern: "/v1/games/:id/age-ratings", auth: "key", entitlement: "age_ratings", handler: ageRatings,
}));
