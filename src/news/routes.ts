import { isGameId } from "../catalog/routes";
import { newsPaidReadEnabled } from "../env";
import { HttpError, json } from "../http";
import type { Route, RouteContext } from "../routes";
import { NEWS_DEFAULT_LIMIT, NEWS_KINDS, NEWS_MAX_LIMIT, readGameNews } from "./read";

async function gameNews(c: RouteContext): Promise<Response> {
  const id = c.params.id.toLowerCase();
  if (!isGameId(id)) throw new HttpError(400, "invalid_game_id", "id must be a catalog game ID");

  const params = c.url.searchParams;
  const rawKind = params.get("kind");
  const kind = NEWS_KINDS.find((value) => value === rawKind) ?? null;
  if (rawKind !== null && kind === null) {
    throw new HttpError(400, "invalid_news_kind", "kind must be patch, hotfix, event or news");
  }
  const rawLimit = params.get("limit") ?? String(NEWS_DEFAULT_LIMIT);
  const limit = Number(rawLimit);
  if (!/^[1-9]\d{0,2}$/.test(rawLimit) || limit > NEWS_MAX_LIMIT) {
    throw new HttpError(400, "invalid_limit", `limit must be an integer from 1 to ${NEWS_MAX_LIMIT}`);
  }
  const page = await readGameNews(c.env.DB, { id, kind, limit, cursor: params.get("cursor") }, Date.now());
  if (!page) throw new HttpError(404, "game_not_found", "Game not found");
  return json(page);
}

export const gameNewsRoute: Route = {
  method: "GET", pattern: "/v1/games/:id/news", auth: "key", entitlement: "news_read",
  enabled: newsPaidReadEnabled, handler: gameNews,
};
