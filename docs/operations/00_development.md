# Development

## First checkout

Use Node.js 24.

```sh
make setup
npm run db:migrate:local
npm run dev
```

`make setup` installs the npm packages and the Git hooks. `npm ci` alone does not install the hooks. The pre-commit hook checks the formatting and lint of the staged files. Your existing Git hooks still run, including the ones from a global `core.hooksPath`. Setup changes only this clone, and its linked worktrees share the hooks. If a worktree sets its own `core.hooksPath` with `git config --worktree`, run `make setup` in that worktree and in the main checkout.

If you move or copy the clone, run `make setup` in the new location before you commit or push. Until then, Git runs no hooks in a moved clone. A copied clone uses the hooks of the original clone, or no hooks if you delete the original. For linked worktrees, run `git worktree repair` first. Then run `make setup` in the main checkout and in each worktree that sets its own `core.hooksPath`.

A pre-push hook can start a script that runs the hook again for the same push. Do not give this script a Git name, such as `git-push`. Its call can look like a real push, and then the hook runs again without end. Rename the script, for example to `notify-push`, and start it by that name. A link with the old name does not help. The hook then runs once. If the script must check a different push, let it run a real `git push`, because its own call of the hook is skipped.

`npm run dev` starts the Worker with `wrangler dev` on local D1, R2 and Queues. `GET /v1/health` returns the API version, commit and D1 reachability.

Tests authenticate as admin with the literal token `test-admin-token` (see `vitest.config.ts`). Local and staging accept only `gda_test_` keys.

Run one Vitest file with `npx --no-install vitest run <path>`.

## Local rehearsals

Run scale, timing, restore, migration and index-build rehearsals on local D1 (`wrangler --local`, Miniflare or the Vitest Workers pool), never on a cloud database. Some replays are opt-in, for example `STEAM_OPENING_REPLAY=on npx vitest run test/steam-opening-replay.test.ts`.
