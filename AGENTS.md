# Game Data API

Game Data API is a standalone Cloudflare Worker sold as a keyed API by TWO Gaming LLC: official-store prices and history, an IGDB-backed catalog with cross-store mappings, and Global ranks and trends. The Worker is `src/`, its D1 schema is `migrations/`, and the TypeScript SDK in `packages/client/` is generated from the OpenAPI contract. Every merge to `main` deploys production automatically ([10_deployments.md](docs/operations/10_deployments.md)); a labeled PR gets its own preview site, and nightly and stable releases only tag what is live.

## What makes Game Data API special?

- Standalone: only Game Data API resources, no shared databases, backdoor endpoints or cross-project bindings.
- Cost floor first: D1 rows, R2 operations, queue messages and third-party API calls are budgeted; changes keep them flat or justify the increase.
- Correct billing and keys over new features.

## A note from Ricky

I like ambitious ideas, simple systems, and software that feels obvious. Do not preserve complexity just because it already exists. Do not introduce machinery because it looks architecturally impressive. Understand the real constraint, then fight for the smallest model that makes the correct behavior unsurprising.

Channel both "measure twice, cut once" and "yagni". Fight scope creep. Try to honor the dev's intent in both a minimal and realistic fashion.

The rest of this document is meant to help you navigate the codebase and make changes effectively. Think of these instructions less as "hard rules", more as "good defaults". The developer's preferences should be able to override anything here.

Run typecheck, lint and focused tests locally before pushing. Prove cloud behaviour on a PR test site within its row budget, and rehearse anything at scale on local D1.

## Terminology

Say **customers** for people and companies who hold API keys, **operators** for whoever runs deploys and collectors, and **maintainers** for contributors to this repo.

- Domain terms (keys, plans, home line, collectors, canaries, Global, test sites): [00_glossary.md](docs/internals/00_glossary.md).

## The ways to hurt yourself

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or `kill` a PID you found by matching a name, path, or worktree string. Your own agent process has this worktree's path in its argv, and this machine runs several other dev servers at once. Kill only a PID you captured at spawn, or the owner of your port from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your worktree.
1. **Using cloud D1 as a test bench.** Each disposable cloud database has a 5,000-row write budget over its lifetime, counting migrations, fixture writes, index writes, triggers and smoke requests. Use tiny synthetic fixtures and bounded jobs for cloud proofs, and keep scheduled collection and bulk queue replays off test sites. Run scale, timing, restore, migration, index-build and 10x rehearsals on local D1 (`wrangler --local`, Miniflare or the Vitest Workers pool); `scripts/benchmark-deals-history.mjs` is the model.
1. **Setting Worker secrets by hand.** Worker secrets come only from the GitHub environment through `scripts/ci-deploy.sh`. Never `wrangler secret put`: the next deploy would not carry the value.
1. **`wrangler delete` on production.** It deletes the Durable Object namespaces and resets every account's monthly usage. Use the reversible workers.dev switch-off in [10_deployments.md](docs/operations/10_deployments.md) instead.
1. **Rolling back across a migration.** A Worker rollback never undoes D1 migrations, and Cloudflare refuses rollbacks across a Durable Object class change. Use the Rollback workflow ([fast-rollback.md](docs/fast-rollback.md)), which refuses unsafe targets, or fix forward.
1. **Breaking a data-source rule.** Banned sources (CheapShark, IsThereAnyDeal, keyshops, gg.deals scraping), archives, paid proxies and store sign-ins are never allowed. See [01_architecture.md](docs/internals/01_architecture.md#data-sources-owner-rules-2026-12-02).

## Rules a check enforces

Trust these checks. Each error names the fix. When a correction repeats, add a check and a row here, not a sentence.

| Rule                                                                      | Enforced by                                                  |
| ------------------------------------------------------------------------- | ------------------------------------------------------------ |
| A migration is expand-only, or marked `-- contract:`                      | `scripts/check-migration-safety.mjs` (CI `Migration safety`) |
| A new migration inserts no `schema_version` row                           | `scripts/check-migration-safety.mjs`                         |
| Migrations apply on local D1 under the 100,000-row budget                 | `make test` (`scripts/ci-d1-row-budget.mjs`)                 |
| A rollback never crosses a destructive migration or Durable Object change | `scripts/rollback-safety.mjs` (Rollback workflow)            |
| Documented routes match served routes, and examples match their schemas   | `test/gateway.test.ts`, `scripts/build-client.mjs`           |
| The MCP registry lists the tools `src/mcp/tools.ts` serves                | `test/mcp-registry.test.ts`                                  |
| Worker `fetch` never uses `redirect: "error"` or a bare `fetch` reference | `eslint.config.mjs`                                          |
| An upsert writes only on change, newest wins, or says why it overwrites   | `eslint.config.mjs` (`local/upsert-guard`)                   |
| PR evidence is never committed                                            | CI `Reject repository-owned PR assets`                       |

## Hit every surface

The most common defect in this repo is a change that works on the path you tested and is missing everywhere else. Before calling API work done, walk this list and say which entries applied:

- **OpenAPI and SDK.** A route change updates `src/openapi.ts` and its examples, and `npm run build:client` still passes.
- **Docs site and MCP.** Check `src/site/` and `src/mcp/` for the same route.
- **Migrations.** A schema change adds a migration that applies cleanly and stays under the row budget.
- **Deploy switches.** A new switch is passed in `scripts/ci-deploy.sh` and listed in health if customers can see it.
- **Docs.** Check whether the change makes existing guidance inaccurate. Follow [Documentation](#documentation).

## Dev servers and test data

See [00_development.md](docs/operations/00_development.md) for setup, local D1, and test keys. Agent-specific rules:

- **Process lifecycle:** Start dev servers, and builds from your own shell so they exit with your session—never detach with `systemd-run`, `nohup`, `setsid`, or `tmux` unless asked. Stop background tasks with your harness's own stop.
- Test sites are for bounded proofs only; delete them when the proof is recorded.
- **Extra checkouts:** Put `git worktree add` next to this worktree, not in `/tmp`, and remove it when done.

## Verifying

- Before you push, run `make fmt lint typecheck` and the Vitest files that cover what you touched. **Do not run repo-wide or full-matrix checks** unless asked—CI owns the full suite.
- Iterate with `npx --no-install vitest run <path>` and `make typecheck`.
- Proof of a fix is not automatically a permanent test: commit a new test only when it clears the keep bar in [15_testing.md](docs/internals/15_testing.md) (zero new tests is valid, and almost never add a new standalone test file for a single bug fix).
- Give user-visible API changes one integrated pass in a real client: `test-app` (primary agent only; subagents do not launch dev servers). Inspect the rendered result and walk the flow as a user using the feature—checking layout, visual hierarchy, and ergonomics—and fix anything rough until you are satisfied before handing back. Report the requests, responses and health output you checked.

## Pull requests

- Never make a PR unless the developer explicitly asks you to do so.
- Conventional commit titles, plain language: `fix(prices): short plain description`.
- Body: the problem in a sentence or two, then how you fixed it. In Verification, list your proof (including ephemeral repro output or captures); `Tests kept: none` is normal when a fix does not clear the keep bar. End with the model and harness that did the work.
- UI changes need before/after images; motion or timing needs a short video. Upload PR evidence to GitHub—never commit PR-only screenshots or assets.
- One request is one PR. Split only when asked. Outside contributions follow [CONTRIBUTING.md](CONTRIBUTING.md#one-problem).
- When babysitting: watch the PR with your forge tooling and end your turn. Do not poll or sleep. Verify each bot finding against the source, fix real ones, dismiss false positives with a written reason. Stay quiet when nothing is new; stop when bots are green on the latest commit.

## Documentation

Most code changes do not need an internal documentation change. Agents can read the code.

- `docs/internals/` is for architectural decisions and their reasons, constraints that span components, and implementation traps that are hard to discover from the source. Before adding a paragraph, ask what a maintainer would get wrong without it. If reading the relevant code answers the question, leave it out.
- Do not document every feature, enumerate fields, methods, constants, timeouts, or migration numbers, narrate control flow, maintain file catalogs, or append PR summaries. Anything that can drift will drift; types, tests, and code already record the implementation. The glossary defines shared vocabulary; it is not a feature index.
- A local reason the code can't show goes in a short nearby code comment. Use an internal doc when the reasoning crosses boundaries or needs context the code cannot carry well. Link to the relevant source instead of copying it.
- When a documented decision or constraint changes, rewrite or remove the affected text. Do not append another account of the new behavior. A new internal page needs a distinct, durable reason to exist.
- `docs/user/` helps users accomplish tasks in the shipped product's voice, without implementation details or contributor tooling. Focus on what a feature does, how to start, and anything unintuitive—not descriptions of buttons, layouts, or UI tweaks.
- `docs/operations/` holds maintainer setup, release, and debugging runbooks. Keep end-user server instructions in `docs/user/`.

## Plans and work artifacts

- Do not commit implementation plans, research notes, or agent scratch files (keep temporary material outside the worktree).
- Track active maintainer work in its GitHub issue or project item; external proposals belong in Ideas discussions. A merged PR is the implementation record.

## Where code lives

- `src/`: the Worker. `index.ts` wires fetch, cron and queue handlers; `routes.ts` and `api.ts` hold the HTTP surface; `auth.ts`, `keys.ts`, `limiter.ts` and `plans.ts` hold accounts and quotas; `prices/`, `catalog/`, `global/`, `news/`, `subscriptions/`, `exports/`, `images/` and `stores/` hold each data area; `mcp/` is the MCP server; `site/` is the public site and docs.
- `migrations/`: D1 migrations, applied in order by CI on every deploy. Check the row budget with `node scripts/ci-d1-row-budget.mjs migrations --max 100000`.
- `packages/client/`: the TypeScript SDK generated from `GET /v1/openapi.json` (`npm run build:client`). Read its [README](packages/client/README.md).
- `scripts/`: deploy (`ci-deploy.sh`, `ci-verify.sh`, `ci-rollback.mjs`, `rollback-safety.mjs`), SDK packing, home-line collectors and read-only ops readers. The `*.node.mjs` files are their tests.
- `test/`: Vitest tests that run inside the Workers pool against migrated local D1.
- `.github/scripts/`: test-site build, deploy and sweep helpers, with Python unit tests in `.github/scripts/tests/`.
- `docs/`: product and operator docs; start with [docs/README.md](docs/README.md).

### Internal docs by area

Read the matching doc before changing code in that area; code review enforces them.

| Area                 | Read first                                                                                               |
| -------------------- | -------------------------------------------------------------------------------------------------------- |
| Architecture         | [00_glossary.md](docs/internals/00_glossary.md), [01_architecture.md](docs/internals/01_architecture.md) |
| Stores and prices    | [stores.md](docs/stores.md), [availability.md](docs/availability.md)                                     |
| Costs                | [cost-performance.md](docs/cost-performance.md)                                                          |
| Deploys and rollback | [10_deployments.md](docs/operations/10_deployments.md), [fast-rollback.md](docs/fast-rollback.md)        |
| Testing              | [15_testing.md](docs/internals/15_testing.md)                                                            |

## Taste

- Complexity belongs in deterministic jobs with budgets, not in per-request paths.
- Inferred types over annotations where the language allows it. Escape hatches around the type system are the enemy.
- Default to no comment. Write one only for a constraint, external quirk, or invariant the code can't show (1–4 lines max; reviewers enforce this).
- Security matters, but do not over-index on dev-mode or maintainer-only features. Read [SECURITY.md](SECURITY.md) before auditing or triaging reports.
- If a rule here fights the task in front of you, say so loudly and get a human sign-off before breaking it.
