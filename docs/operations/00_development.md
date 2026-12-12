# Development

## First checkout

Use Node.js 24.

```sh
npm ci
npm run db:migrate:local
npm run dev
```

`npm run dev` starts the Worker with `wrangler dev` on local D1, R2 and Queues. `GET /v1/health` returns the API version, commit and D1 reachability.

Tests authenticate as admin with the literal token `test-admin-token` (see `vitest.config.ts`). Local and staging accept only `gda_test_` keys.

## The commands CI runs

CI runs the `Makefile` targets `fmt`, `lint`, `typecheck`, `build` and `test`. Run one Vitest file with `npx --no-install vitest run <path>`.

## Local rehearsals

Run scale, timing, restore, migration and index-build rehearsals on local D1 (`wrangler --local`, Miniflare or the Vitest Workers pool), never on a cloud database. Some replays are opt-in, for example `STEAM_OPENING_REPLAY=on npx vitest run test/steam-opening-replay.test.ts`.
