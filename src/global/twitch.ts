/**
 * Display only: Twitch's Developer Services Agreement (§VI.C) bars selling Twitch data or insights
 * derived from it, so these numbers never enter the paid API or our blended score.
 */
import type { IgdbClient } from "../catalog/igdb";
import { CatalogSourceError, object } from "../catalog/stores";

export const TWITCH_TOP_GAMES = 100;
export const TWITCH_STREAM_PAGES = 10;

export interface TwitchGame {
  twitch_game_id: string;
  igdb_id: number | null;
  rank: number;
  viewers: number;
  channels: number;
}

function twitchId(value: unknown): string {
  if (typeof value !== "string" || !/^\d{1,20}$/.test(value))
    throw new CatalogSourceError("invalid_twitch_page");
  return value;
}

const PAGE_SIZE = 100;
const MAX_VIEWERS = 100_000_000;

function page(raw: unknown): { data: Record<string, unknown>[]; cursor: string | null } {
  const body = object(raw);
  if (!Array.isArray(body.data) || body.data.length > PAGE_SIZE)
    throw new CatalogSourceError("invalid_twitch_page");
  // Helix sends `pagination: {}` on the last page; any other shape is malformed.
  if (
    body.pagination !== undefined &&
    (body.pagination === null ||
      typeof body.pagination !== "object" ||
      Array.isArray(body.pagination))
  ) {
    throw new CatalogSourceError("invalid_twitch_page");
  }
  const cursor = object(body.pagination).cursor;
  if (
    cursor !== undefined &&
    cursor !== "" &&
    (typeof cursor !== "string" || !/^[\w=+/-]{1,512}$/.test(cursor))
  ) {
    throw new CatalogSourceError("invalid_twitch_page");
  }
  return {
    data: body.data.map(object),
    cursor: typeof cursor === "string" && cursor !== "" ? cursor : null,
  };
}

export async function readTwitch(client: IgdbClient): Promise<TwitchGame[]> {
  const top = page(await client.helix("games/top", { first: String(TWITCH_TOP_GAMES) }));
  const games = new Map<string, TwitchGame>();
  for (const row of top.data) {
    const id = twitchId(row.id);
    if (games.has(id)) continue;
    // Helix returns "" for categories that have no IGDB game.
    const igdb =
      typeof row.igdb_id === "string" && /^[1-9]\d{0,9}$/.test(row.igdb_id)
        ? Number(row.igdb_id)
        : null;
    games.set(id, {
      twitch_game_id: id,
      igdb_id: igdb,
      rank: games.size + 1,
      viewers: 0,
      channels: 0,
    });
  }
  const seenStreams = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  for (let index = 0; index < TWITCH_STREAM_PAGES; index++) {
    const params: Record<string, string> = { first: String(PAGE_SIZE), type: "live" };
    if (cursor) params.after = cursor;
    const streams = page(await client.helix("streams", params));
    for (const stream of streams.data) {
      const viewers = stream.viewer_count;
      if (
        typeof viewers !== "number" ||
        !Number.isSafeInteger(viewers) ||
        viewers < 0 ||
        viewers > MAX_VIEWERS
      ) {
        throw new CatalogSourceError("invalid_twitch_page");
      }
      const id = twitchId(stream.id);
      if (seenStreams.has(id)) continue;
      seenStreams.add(id);
      // "" is an uncategorized stream; any other category ID must be well formed.
      if (stream.game_id !== "") twitchId(stream.game_id);
      const game = games.get(stream.game_id as string);
      if (!game) continue;
      game.viewers += viewers;
      game.channels += 1;
    }
    cursor = streams.cursor;
    if (cursor && seenCursors.has(cursor)) throw new CatalogSourceError("invalid_twitch_page");
    // An empty page can still carry a cursor (the list shifts while it is read): follow it.
    if (!cursor) break;
    seenCursors.add(cursor);
  }
  return [...games.values()];
}
