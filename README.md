# Game Data API

A standalone Cloudflare Worker for official-store prices, game catalog data and Global game rankings.

## Local development

Use Node.js 24 and run the local D1 migration before starting the Worker.

```sh
npm ci
npm run db:migrate:local
npm run dev
```

`GET /v1/health` returns the API version, commit and D1 reachability. It returns HTTP 503 when it cannot read the schema version. JSON errors have an `error` object with `code`, `message` and `referenceId`. The `X-Request-Id` header carries the same reference.

## Deployments

CI checks types, lint, Worker tests and a clean D1 migration on pull requests and pushes to `main`. On `main` it then applies staging D1 migrations, deploys that commit, and checks that live health returns HTTP 200 with the expected version and commit.

The GitHub `staging` environment is restricted to `main`. It holds the `CLOUDFLARE_ACCOUNT_ID` and `STAGING_URL` variables and the `CLOUDFLARE_API_TOKEN` secret. The Worker has dedicated D1, R2, Queue and Analytics Engine bindings. Wrangler's top-level config is for local development.

Production has its own binding names in Wrangler. Provision and pin the production resources, configure the public route, and set up the protected production workflow as part of the first production release under the release gate in AGENTS.md.
