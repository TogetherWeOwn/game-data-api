/**
 * Twitch live viewers per game, read with the Twitch app that IGDB already uses. Display only:
 * Twitch's Developer Services Agreement (§VI.C) bars selling Twitch data or insights derived from
 * it, so these numbers never enter the paid API or our blended score.
 */
import type { IgdbClient } from "../catalog/igdb";
import { CatalogSourceError, object } from "../catalog/stores";

/** Twitch's top categories we keep, in Twitch's own order. */
export const TWITCH_TOP_GAMES = 100;
/** Pages of the most-watched live streams summed per category (100 streams a page). */
export const TWITCH_STREAM_PAGES = 10;

export interface TwitchGame {
  twitch_game_id: string;
  igdb_id: number | null;
  rank: number;
  viewers: number;
  channels: number;
}

function twitchId(value: unknown): string {
  if (typeof value !== "string" || !/^\d{1,20}$/.test(value)) throw new CatalogSourceError("invalid_twitch_page");
  return value;
}

function page(raw: unknown): { data: Record<string, unknown>[]; cursor: string | null } {
  const body = object(raw);
  if (!Array.isArray(body.data)) throw new CatalogSourceError("invalid_twitch_page");
  const cursor = object(body.pagination).cursor;
  return {
    data: body.data.map(object),
    cursor: typeof cursor === "string" && cursor.length > 0 && cursor.length <= 512 ? cursor : null,
  };
}

/** Twitch's top games with viewers and channels summed over the top live streams. `onCall` counts Helix calls. */
export async function readTwitch(client: IgdbClient, onCall: () => void): Promise<TwitchGame[]> {
  onCall();
  const top = page(await client.helix("games/top", { first: String(TWITCH_TOP_GAMES) }));
  const games = new Map<string, TwitchGame>();
  for (const row of top.data) {
    const id = twitchId(row.id);
    if (games.has(id)) continue;
    // Helix returns "" for categories that have no IGDB game.
    const igdb = typeof row.igdb_id === "string" && /^[1-9]\d{0,9}$/.test(row.igdb_id) ? Number(row.igdb_id) : null;
    games.set(id, { twitch_game_id: id, igdb_id: igdb, rank: games.size + 1, viewers: 0, channels: 0 });
  }
  let cursor: string | null = null;
  for (let index = 0; index < TWITCH_STREAM_PAGES; index++) {
    const params: Record<string, string> = { first: "100", type: "live" };
    if (cursor) params.after = cursor;
    onCall();
    const streams = page(await client.helix("streams", params));
    for (const stream of streams.data) {
      const viewers = stream.viewer_count;
      if (typeof viewers !== "number" || !Number.isSafeInteger(viewers) || viewers < 0) {
        throw new CatalogSourceError("invalid_twitch_page");
      }
      const game = typeof stream.game_id === "string" ? games.get(stream.game_id) : undefined;
      if (!game) continue;
      game.viewers += viewers;
      game.channels += 1;
    }
    cursor = streams.cursor;
    if (!cursor || streams.data.length === 0) break;
  }
  return [...games.values()];
}
