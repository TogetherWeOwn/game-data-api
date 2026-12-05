# Game Data API TypeScript client

`@togetherweown/game-data-client` uses native `fetch` on Node.js 24 and other server runtimes with the same API. It covers the customer endpoints in the Game Data API OpenAPI document.

Copy the `npm install` command from the [TypeScript client docs](https://game-data-api-production.5150.workers.dev/docs#typescript-client) into your project. The docs also link to SHA-256 checksums for the tarball and its matching OpenAPI snapshot.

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

## Page through current deals

After installing the client, set `GDA_KEY` and run this bundled example from your Node.js 24 project.

```sh
cp node_modules/@togetherweown/game-data-client/examples/deals.mts ./deals.mts
node deals.mts
```

The example walks Steam's US deals in USD with discounts of 50% or more. It writes one JSON offer per line to stdout and prints page request IDs and the request count to stderr. Pass a page size from 1 to 100 as an argument to change the default of 100. For staging, also set `GDA_URL` to the staging origin.

It follows `next` as `cursor` until `next === null`, including after empty pages, and keeps the filters and page size fixed. Press Ctrl+C to cancel. On an API error it stops, prints the request ID, and reports when another attempt can be made if the response includes `Retry-After`.

From a repository checkout, run `npm ci` and `npm pack ./packages/client` to build a local tarball. The build validates examples and includes the customer OpenAPI snapshot used to generate the types. To build against a deployed version of the contract, run `node scripts/build-client.mjs https://YOUR-WORKER` from the repository root and then `npx tsc -p packages/client/tsconfig.json`. The deployed contract must include customer operation IDs.
