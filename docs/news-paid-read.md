# Paid official update history

Starter, Pro and Business keys can call `GET /v1/games/{id}/news` when paid news is enabled. Every admitted request spends one quota unit. The response includes the canonical catalog ID and the health of its tracked official feeds. A fresh feed can return an empty page, and stale feeds can still have readable history.

Use the optional `kind` filter for patches, hotfixes, events or news. The default page size is 20 and the maximum is 100. Pass `next` as `cursor` with the same requested catalog ID and kind. When timestamps match, the source event identity determines the order. The cursor follows the current history as publishers edit or remove posts.

The [OpenAPI operation](../src/news/openapi.ts) lists every public field. An eligible post includes attributed facts, the verbatim title, an optional original rewrite of up to 300 characters and the official link. Posts with reserved or unresolved rights include attributed facts, title and link. A completed takedown leaves the official link at the end of unfiltered history. The route reads primary D1 and sends `Cache-Control: no-store`.

Use the OpenAPI document from an enabled Worker to generate a client for paid news. The default SDK build excludes the gated operation.

## Verify and activate

Run the protected **Test site** workflow on main with the paid-read PR number and its exact head SHA. Apply the `test-site` label to build the artifact first. Set `verify_paid_news=true` and `cleanup_after_smoke=true`. The workflow deploys a Worker and database under a disposable workers.dev site, runs synthetic entitlement, exact quota, merge, pagination, coverage and takedown checks, then deletes the site. The focused Workers test also verifies the route's Analytics Engine event fields and billable outcomes.

After Steam ingest, publisher takedowns and the hosted proof pass their release gates, set `NEWS_PAID_READ=on` in the relevant GitHub deployment environment and use the protected deploy. To close paid reads, remove the variable or set it to `off` and redeploy. Collection uses its own switch.

See the [publisher feed coverage report](publisher-news-coverage.md) for admission evidence and the collection switch.
