export const IGDB_URL = "https://www.igdb.com";

export function igdbGameUrl(value: unknown): string | undefined {
  return typeof value === "string" && /^https:\/\/(?:www\.)?igdb\.com\/games\/[a-z\d_-]+\/?$/.test(value)
    ? value : undefined;
}

export function igdbAttribution(gameUrl?: unknown) {
  return { source: "IGDB" as const, url: IGDB_URL, game_url: igdbGameUrl(gameUrl) };
}
