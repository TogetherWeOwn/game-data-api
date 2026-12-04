# Game Data API TypeScript client

`@togetherweown/game-data-client` uses native `fetch` on Node.js 24 and other server runtimes with the same API. It covers the customer endpoints in the Game Data API OpenAPI document.

From the repository root, build a tarball and install it in your application:

```sh
npm ci
npm pack ./packages/client
npm install /path/to/togetherweown-game-data-client-0.1.0.tgz
```

```ts
import { createGameDataClient, GameDataError } from "@togetherweown/game-data-client";

const api = createGameDataClient({ apiKey: process.env.GDA_KEY });

try {
  const { data: game } = await api.request("getGameByExternalId", {
    path: { provider: "steam", externalId: "1245620" },
  });
  const { data, response } = await api.request("getGamePrices", {
    path: { id: game.data.id },
    query: { region: "us" },
  });
  console.log(data.data.summary, response.headers.get("X-Quota-Remaining"));
} catch (error) {
  if (!(error instanceof GameDataError)) throw error;
  console.error(error.code, error.message, error.referenceId, error.help);
}
```

`path`, `query` and `body` are typed per operation. Pass `signal` to cancel a request. The client returns the decoded JSON as `data` and exposes HTTP headers via `response`. For non-2xx responses, `GameDataError` exposes `status`, `code`, `message`, `referenceId`, `help`, and `response.headers`, including `Retry-After` when supplied. Network and cancellation errors propagate from `fetch`.

Use a production `gda_live_` key with the default base URL. For staging, set `baseUrl` to the staging Worker origin and use a `gda_test_` key. Keep API keys on your server. `getHealth`, `listPlans` and `getOpenApi` also work without a key.

`npm run build:client` validates the examples and builds the client against the contract the current checkout serves. To build against a deployed version of the contract, run `node scripts/build-client.mjs https://YOUR-WORKER` from the repository root and then `npx tsc -p packages/client/tsconfig.json`. The deployed contract must include customer operation IDs.
