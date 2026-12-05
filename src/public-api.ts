export const PUBLIC_API_ORIGIN = "https://game-data-api-production.5150.workers.dev";
export const STAGING_API_ORIGIN = "https://game-data-api-staging.5150.workers.dev";
export const EXAMPLE_GAME_ID = "00000000-0000-4000-8000-000000000001";
/** The docs' example game is priced on Steam in every region we read. */
export const EXAMPLE_GAME = { steamAppId: "1245620", igdbUrl: "https://www.igdb.com/games/elden-ring" } as const;
export const STEAM_WINTER_SALE_2026 = {
  id: "steam-winter-2026",
  startsAt: "2026-12-17T18:00:00.000Z",
  endsAt: "2027-01-04T18:00:00.000Z",
} as const;
