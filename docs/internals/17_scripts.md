# Scripts

- Scripts under `scripts/` are Node ESM (`.mjs`) or Bash. Each `<name>.mjs` with logic worth pinning has a `<name>.node.mjs` test run by `npm run test:ops`.
- Deploy scripts (`ci-*.sh`, `ci-*.mjs`) read credentials only from step environment variables set by the workflow, never from files in the repo.
- Ops readers are read-only: they never write to D1, R2 or a store.
- Home-line collectors call stores only through `page-read` with caller `game-data-api:<job>` and post to signed ingest.
