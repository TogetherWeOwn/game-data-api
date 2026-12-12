---
name: test-app
description: Run Game Data API locally and verify a change against the real Worker on local D1.
---

1. `npm ci`, then `npm run db:migrate:local`, then `npm run dev`.
2. Check `GET http://localhost:8787/v1/health` answers 200.
3. Create a `gda_test_` key through the local signup flow (outside production the sign-up link shows on the page), then call the changed routes with `Authorization: Bearer <key>`.
4. For contract changes, read `GET /v1/openapi.json` and run `npm run build:client`.
5. For a change that needs real cloud resources, label the PR `test-site` and follow the test-site steps in docs/operations/10_deployments.md. Keep within the 5,000-row budget.
6. Report the requests you made, the responses, and anything you could not check locally.
