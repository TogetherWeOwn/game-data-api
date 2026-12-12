# Scripts

- Deploy scripts (`ci-*.sh`, `ci-*.mjs`) read credentials only from step environment variables set by the workflow, never from files in the repo.
- Ops readers are read-only: they never write to D1, R2 or a store.
