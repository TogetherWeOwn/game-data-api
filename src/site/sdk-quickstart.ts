export function sdkQuickstart(steamAppId: string): string {
  return `import { createGameDataClient } from "@togetherweown/game-data-client";

const api = createGameDataClient({
  apiKey: process.env.GDA_KEY,
  baseUrl: process.env.GDA_URL,
});
const { data: game } = await api.request("getGameByExternalId", {
  path: { provider: "steam", externalId: "${steamAppId}" },
});
console.log(game.data.id);`;
}
