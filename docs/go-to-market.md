# Go to market: free developer listings

GDA-CUSTOMER1. Where to list the Game Data API for free so developers find it, with text ready to paste. **Nothing here has been submitted, and no accounts have been created.** Each submission goes from an owner account.

## Before submitting

**Owner checklist:** [listing-submission-checklist.md](./listing-submission-checklist.md) covers every submission below in one sitting.

Prerequisites, verified on production on 2026-12-05 (commit `7a766b0`, live Stripe, webhook verified) with an operator-created Free account whose `gda_live_` key was revoked and the account suspended afterwards:

| Check | Result |
|---|---|
| Docs quick start in Node.js 24 (`fetch`, copied from `/docs`) | 200: Steam app 1245620 lookup, then `/v1/games/{id}/prices?region=us` |
| Docs quick start in Python with `requests` | 200 on both calls; quota and `RateLimit-*` headers present |
| Postman collection (`/docs/game-data-api-steam-sale.postman_collection.json`, run with newman 6) | Free current price 200. Starter sale lows 403 `entitlement_required` with the upgrade message, as expected on Free |
| Starter Checkout from a Free key (`POST /v1/billing/checkout`) | 201 with a `cs_live_` session; the Stripe page "Subscribe to Game Data API" opened. Nothing was paid and the session expires unused |
| `/pricing` | Free $0, Starter $29, Pro $99, Business $299 a month |

Known gap: Python's built-in `urllib` with its default User-Agent is refused at the `workers.dev` edge (403, error 1010). `requests`, Node, curl and Postman work. Queue row CEIL-FIRST-CALL-PYTHON-STDLIB tracks the fix. The paste text below doesn't promise stdlib examples.

The `workers.dev` links stay valid if a custom domain is added later (`workers_dev` stays on), so listing now doesn't create a broken link.

**Data rules for all listing text:** we sell only our own data (prices, price history, ranks and trend scores, cross-store ID mappings). Never describe IGDB names, descriptions, images or ratings as part of the API. Say "official stores", never keyshops. Don't name a store as a partner.

## Tagged links per channel

Every listing links with `?source=<channel>`. `/docs` and `/` carry the tag into their "Get a free key" links (the landing page also tags its plan cards), and `/signup` keeps it through the emailed link. The funnel (`GET /v1/admin/funnel`, `listingSignups`) then counts new-account link requests, keys issued, first data calls, Checkout reached and paid plans per channel over 90 days. Only the channels in `LISTING_SIGNUP_SOURCES` (`src/signup-source.ts`) are recorded; any other value is ignored. Add a channel there before listing on a new site. Sign-in links for existing accounts are never counted.

| Channel | `source` | Link to submit |
|---|---|---|
| public-apis/public-apis | `public-apis` | `https://game-data-api-production.5150.workers.dev/docs?source=public-apis` |
| public-api-lists/public-api-lists | `public-api-lists` | `https://game-data-api-production.5150.workers.dev/docs?source=public-api-lists` |
| marcelscruz/public-apis (publicapis.dev) | `publicapis-dev` | `https://game-data-api-production.5150.workers.dev/docs?source=publicapis-dev` |
| APIs.guru | `apis-guru` | Spec URL `https://game-data-api-production.5150.workers.dev/v1/openapi.json` (untagged); website field `https://game-data-api-production.5150.workers.dev/docs?source=apis-guru` |
| Postman Public API Network | `postman` | `https://game-data-api-production.5150.workers.dev/docs?source=postman` |
| RapidAPI Hub | `rapidapi` | `https://game-data-api-production.5150.workers.dev/?source=rapidapi` |
| APILayer | `apilayer` | `https://game-data-api-production.5150.workers.dev/?source=apilayer` |
| Free Public APIs | `freepublicapis` | `https://game-data-api-production.5150.workers.dev/docs?source=freepublicapis` (test URL: `/v1/plans`) |
| Product Hunt | `product-hunt` | `https://game-data-api-production.5150.workers.dev/?source=product-hunt` |
| Hacker News (Show HN) | `hacker-news` | `https://game-data-api-production.5150.workers.dev/docs?source=hacker-news` |
| Reddit | `reddit` | `https://game-data-api-production.5150.workers.dev/docs?source=reddit` |
| dev.to | `dev-to` | `https://game-data-api-production.5150.workers.dev/docs?source=dev-to` |
| Hashnode | `hashnode` | `https://game-data-api-production.5150.workers.dev/docs?source=hashnode` |

Links used below (production):

- Site: `https://game-data-api-production.5150.workers.dev/`
- Docs: `https://game-data-api-production.5150.workers.dev/docs`
- OpenAPI 3.1: `https://game-data-api-production.5150.workers.dev/v1/openapi.json`
- Pricing: `https://game-data-api-production.5150.workers.dev/pricing`

## Steam Winter Sale campaign

Send developers to `/steam-winter-sale` for the December 17, 2026 to January 4, 2027 event. The guide links to Free signup and Starter historical lows. Its sample is a dated US storefront observation for Steam app 1245620, in USD minor units. [Production landing page](https://game-data-api-production.5150.workers.dev/steam-winter-sale) · [Steamworks dates](https://partner.steamgames.com/doc/marketing/upcoming_events/2026_winter_sale) · [Official sample JSON](https://store.steampowered.com/api/appdetails?appids=1245620&cc=us&filters=price_overview)

Run the production readout with the existing Cloudflare Analytics Read and Game Data API operator credentials. Pass one or more completed UTC days.

```sh
node --env-file=/home/ubuntu/secure-drop/cf-game-data-api-production-analytics-ro.env \
  --env-file=/home/ubuntu/t3-handoff/secrets/game-data-api/admin-production.env \
  scripts/read-winter-sale-visits.mjs 2026-12-17 2026-12-18
```

The readout pairs the Cloudflare Web Analytics page-load count for the exact production host and `/steam-winter-sale` with the `steam-winter-sale-2026` accepted signup-link attempts from `GET /v1/admin/funnel`. It reports attempts per 100 measured page loads for the same UTC day when the page-load count is positive and signup tracking covers the day. Cloudflare estimates page loads from sampled browser beacons, and some visitors block those beacons. Repeat loads and accepted retries can each contribute more than once. [Cloudflare metric definitions](https://developers.cloudflare.com/web-analytics/data-metrics/high-level-metrics/) · [Signup cohort definitions](./operator-scorecard.md)

An empty Cloudflare result means no reported observations. A returned zero is a measured zero. A missing day in a valid tagged funnel means zero accepted tagged attempts within the retention window. Signup attribution started partway through December 5, so December 6 is the first fully tracked day. A failed provider read produces an unavailable value and a nonzero exit status.

The December 17 daily row covers the whole UTC day. Its separate `openingHours` row pairs page loads with accepted tagged new-account links created from 18:00 UTC through midnight, excluding the midnight boundary and withdrawn failed deliveries. The rate requires a reported signup count for those exact six hours and a positive measured page-load count. Deploy in time for the hourly job to mark coverage by the December 17 17:07 UTC tick. Check `saleSignupCohort.openingHours` in the authenticated funnel response for matching timestamps and `pending` status. The count stays pending until 00:01 UTC to let background issuance and withdrawal finish. Missing or late signup tracking leaves the count and rate unavailable. December 18 is the first complete UTC day of the sale.

If a protected rollback removes signup tracking before the window ends, clear `sale_opening_signups.tracking_started_at` for this window with the release rollback. An hourly run on a restored tracking build can mark coverage again before the window opens. After opening, the cleared value records the coverage gap even after tracking code returns. The migration is additive, so the previous Worker can run with the table in place.

Run the opening in time order from the [opening runbook](./winter-sale-opening-runbook.md).

Run the production keyed route report from 20:02 UTC on December 17 and compare it with the matched Thursday pre-sale window. [Winter Sale keyed route outcomes](./winter-sale-route-outcomes.md)

## Ready-to-paste text

**Name:** Game Data API

**One line (≤ 100 characters, no trailing period, for GitHub lists):**

> Official-store game prices and price history, popularity ranks, and cross-store game ID mappings

**Short (≈ 300 characters):**

> Game Data API is a REST API for game developers and deal, catalog and analytics sites. Get current prices and price history from official stores (Steam, GOG, Epic and more), our Global popularity ranks and trend scores, and one ID that maps a game across stores. Free plan with 10,000 requests a month, no card.

**Long (directories with a description field):**

> Game Data API gives you three things in one JSON API with a single key:
>
> - **Store prices and price history.** Current price, discount and currency per region, read from each official store's own public data, with the store named and linked on every price. Price history, all-time and per-store lows, batch lookups of up to 100 games, and a deals feed. Official stores only, no keyshops.
> - **Ranks and trends.** Our own Global popularity ranks with 24-hour and 7-day changes and trend scores.
> - **Cross-store IDs.** Look a game up by any store's ID and get its IDs on every other store we match (Steam, GOG, Epic, PlayStation, Xbox and more).
>
> Free plan: 10,000 requests a month, 60 a minute and 7 days of price history, no card. Paid plans through Stripe: Starter ($29 a month, 250,000 requests, 90 days of history and historical lows), Pro ($99, 2 million, a year of history and bulk exports) and Business ($299, 10 million, full history). OpenAPI 3.1 spec, a Postman collection, copy-paste curl, JavaScript and Python examples, `RateLimit-*` and quota headers on metered calls, and JSON errors with a link to the fix.
>
> Run by TWO Gaming LLC.

**Tags / categories:** Games, Gaming, Video games, Prices, E-commerce, Price tracking, Data.

**Auth:** API key (`Authorization: Bearer <key>`). **HTTPS:** Yes. **CORS:** No (keys are server-side only).

**GitHub-list table row** (public-apis format; for the other lists swap the `source` value from the table above):

```
| [Game Data API](https://game-data-api-production.5150.workers.dev/docs?source=public-apis) | Official-store game prices and price history, popularity ranks, and cross-store game ID mappings | `apiKey` | Yes | No |
```

## Where to list

Priority: **1** = do first (free, developer audience, little effort). Account column: what the owner needs. Checked 2026-12-04, links tagged 2026-12-05; re-read each site's current rules before submitting.

| Pri | Listing | How to submit | Owner account needed | Notes |
|---|---|---|---|---|
| 1 | **public-apis/public-apis** (GitHub, the largest list) | Pull request adding the table row above to **Games & Comics**, in alphabetical order | GitHub account (the `TogetherWeOwn` org or the owner) | Their `CONTRIBUTING.md`: the API must have a free tier, the description must be ≤ 100 characters, and PRs that read as marketing are rejected. Keep the PR text factual. |
| 1 | **public-api-lists/public-api-lists** (GitHub, also browsable as a website and JSON) | Pull request, same row, **Games & Comics** | GitHub account | Same table columns. |
| 1 | **marcelscruz/public-apis** (GitHub, publicapis.dev) | Pull request; its README table has an extra "Call this API" (Postman) column | GitHub account | Do the Postman listing first and add the Run-in-Postman link, or leave that column empty. |
| 1 | **APIs.guru OpenAPI directory** | "Add API" on apis.guru: submit the OpenAPI URL above | GitHub account (submission becomes a GitHub issue or PR) | Machine-readable, and other catalogs and code generators pull from it. Needs the spec URL to stay stable, which argues for the custom domain first. |
| 2 | **Postman Public API Network** | Create a public workspace and import `/v1/openapi.json` as a collection with a `GDA_KEY` variable | Postman account (free team) | Gives a "Run in Postman" button for the docs and for marcelscruz's list. Never put a real key in the collection. |
| 2 | **RapidAPI Hub** | Add the API as a provider, import the OpenAPI spec, set a free plan, and link to our own signup | RapidAPI provider account | Listing is free, but RapidAPI takes a cut of payments made through it. List the API, and point paid upgrades to our own pricing. Check its terms on links to external billing before publishing. |
| 2 | **APILayer marketplace** | Provider application form | APILayer provider account | Curated, so approval isn't guaranteed. Revenue share if billing runs through them. |
| 2 | **Free Public APIs** (freepublicapis.com) | Submission form on the site | Probably none (a contact email) | Lists APIs with a free tier and tests them on a schedule; give it the `/v1/plans` or `/v1/health` URL, which needs no key. |
| 3 | **Product Hunt** | Launch post with the short text and screenshots of `/docs` and the dashboard | Product Hunt account (personal maker profile) | One-day spike; best after the custom domain and a short demo. |
| 3 | **Hacker News: Show HN** | "Show HN: Game Data API – official-store game prices, ranks and cross-store IDs" linking to `/docs` | HN account | Post as the maker and answer comments the same day. Be plain about sources (official stores only) and limits. |
| 3 | **Reddit**: r/gamedev, r/webdev (Showoff Saturday), r/SideProject | Text post with the short description and a curl example | Reddit account with some history (new accounts get filtered) | Read each subreddit's self-promotion rules; r/gamedev allows it only in specific threads. |
| 3 | **dev.to / Hashnode article** | "Track game prices across Steam, GOG and Epic in 20 lines" using the quick start | dev.to or Hashnode account | Long-tail search traffic; reuse the docs examples. |

Not worth doing: **ProgrammableWeb** shut down in 2023. Directories that charge for a listing are out of scope.

## After listing

- Watch new signups on staging and production. Account `createdAt` is in D1 `accounts`; first calls come from the Analytics Engine metering dataset (`GET /v1/usage?breakdown=true` per account).
- Watch for free accounts that hit `quota_exceeded`. Their error and the dashboard both link to the upgrade, so that is the conversion point to track.
- Keep listing text in step with `src/plans.ts`. When a plan's limits change, update this file and every listing that quotes them.
