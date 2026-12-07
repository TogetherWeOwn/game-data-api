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

| Command          | What it runs                                                                                                                                    |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `make lint`      | `npm run lint` (ESLint)                                                                                                                         |
| `make typecheck` | `npm run typecheck` (`tsc --noEmit`)                                                                                                            |
| `make test`      | test-site unit tests, a clean local D1 migration with the 100,000-row budget check, then `npm test` (SDK, ops scripts and Vitest with coverage) |
| `make build`     | builds, packs and verifies the TypeScript SDK, then checks the Worker bundle stays under 10 MiB gzip for staging and production                 |

Run one Vitest file with `npx --no-install vitest run <path>`.

## Local rehearsals

Run scale, timing, restore, migration and index-build rehearsals on local D1 (`wrangler --local`, Miniflare or the Vitest Workers pool), never on a cloud database. Some replays are opt-in, for example `STEAM_OPENING_REPLAY=on npx vitest run test/steam-opening-replay.test.ts`.
