# Self-serve funnel run, staging, 2026-12-04

GDA-CUSTOMER1. A new customer walks the paid funnel on staging (`https://game-data-api-staging.5150.workers.dev`, commit `92d2a1a`) in a fresh browser (agent-browser) and with curl, Node and Python. Stripe is in test mode on staging. The key was never printed or saved outside a `0700` temp directory.

## Steps and results

| # | Step | Result |
|---|------|--------|
| 1 | `/pricing`: four plans, Free $0, Starter $29, Pro $99, Business $299 a month (Stripe test prices), limits from `src/plans.ts` | Pass |
| 2 | "Choose Starter" → `/signup?plan=starter`, enter email | Pass. Staging shows the single-use link on the page (email delivery is off on staging) |
| 3 | Open link → Confirm → "Your account is ready" with account ID and a `gda_test_` key shown once | Pass. "Continue to checkout" keeps the Starter choice |
| 4 | First calls from the quick start: mapping, price, price history, ranks, usage | **Fail: 2 of 5 commands.** The example game (Steam 1091500) is not in staging's tracked set, so both price calls returned `404 not_tracked`. Mapping, ranks and usage passed with correct `RateLimit-*` and `X-Quota-*` headers |
| 5 | Errors: no key, bad key, wrong-environment key, unknown route, unknown game | Pass on status and code. Messages gave no next step |
| 6 | Free plan rate limit: 70 calls in a burst | Pass: `429 rate_limited`, `Retry-After`, `RateLimit-Remaining: 0`. Message gave no next step or upgrade |
| 7 | Dashboard (`/dashboard?plan=starter`) right after the burst | **Confusing:** the account and key list stayed empty. The per-minute 429 was handled as if the monthly quota were used up, and the "Selected the Starter plan" notice replaced that message |
| 8 | Dashboard → Starter → Stripe Checkout (test card 4242…, US, ZIP) | Pass. Back on `/dashboard?checkout=success`: "Payment received", plan Starter, 300 a minute, 250,000 a month, same key |
| 9 | Paid limits: 80 calls in a burst | Pass: no 429, `RateLimit-Limit: 300`, `X-Quota-Limit: 250000` |
| 10 | Usage: `GET /v1/usage` and `?breakdown=true`, dashboard usage panel | Pass. Per-route rows from Analytics Engine, including the earlier `rate_limited` calls (not billable) |
| 11 | Quick start in Node (`fetch`) and Python (`urllib`) | Node passed. **Python failed:** Cloudflare refuses the default `Python-urllib` User-Agent with `403 error code: 1010` on staging and production workers.dev before the Worker runs |

## Fixed in this PR

- Quick start example game is now Elden Ring (Steam 1245620). Mapping, price and history all return 200 on staging. The landing sample no longer shows a slug the API does not return.
- Docs quick start: copy-paste curl, JavaScript (`fetch`) and Python (standard library) examples, each run against staging; an Authentication section; an errors table (401, 403, 404, 429 codes and what to do); a note that the API never answers 402 because over-limit requests are refused, not billed.
- Python example sends its own `User-Agent`, and the docs say why.
- Every error a customer can fix carries a `help` link (additive field in the `Error` schema), and the link always points at a step this deployment supports. Docs for a missing, invalid or wrong-environment key. For a revoked or expired key, `/signup` where emailed sign-in reaches existing accounts (production), otherwise `/contact` (staging links only create accounts). `/contact` for a suspended account. Past a limit: a Free account gets `/pricing` (rate limit) or `/dashboard?plan=starter` (quota) while Checkout is open; a paid account, or any account while Checkout is closed, gets `/contact`. Plan advice is dropped when the limiter's limits aren't the cached plan's, for example in the seconds after an upgrade.
- 429 messages name the plan, the effective limit (the same number as the `RateLimit-Limit` and `X-Quota-Limit` headers), when to retry or when the quota resets, and the next plan up. 401 messages say what to check.
- Pricing FAQ: free plan is for evaluation (every endpoint, no card), what happens at each limit, how to upgrade, how to change or cancel, what data is and isn't included (no IGDB fields).
- Dashboard: a per-minute 429 now says so instead of claiming the monthly quota is used up, and a chosen plan no longer overwrites that message. A subscriber who has used up the quota sees the contact line. The plan shows its name.
- Quick-start samples handle `price: null` and say how to run them (`node quickstart.mjs`, `python3 quickstart.py`).

## Not fixed here (owner or other workstreams)

- **Stripe Checkout line item** reads "Game Data API subscription (TWO Gaming LLC)" with no plan name, and adaptive pricing defaulted to EUR for this browser. That is Stripe product and price configuration (owner, or GDA-PORTAL with #85). Suggest naming each product "Game Data API Starter/Pro/Business".
- **No self-serve cancel or plan change.** The dashboard says "contact us" (matches the Terms). A Stripe customer-portal link would remove that friction; it is billing code, so it belongs to GDA-PORTAL.
- **`/v1/usage` `quota.used` includes units leased to edge isolates but not yet spent** (`reserved`). In this run it read 192 used (128 reserved), and later 145 used (0 reserved), so the number went down. Either report `used - reserved`, or say in the schema that `used` includes reservations. This is limiter semantics, so it was left for a separate change.
- **Sign-in always issues a new key.** At 10 active keys, sign-in returns `409 key_limit_reached`. A customer who has lost every key and already has 10 active ones can only recover through support.
- **A cached deny can repeat old plan advice for up to 10 seconds after an upgrade.** An isolate that cached a Free quota denial just before the upgrade landed can still say "upgrade to Starter". Following it is harmless: Checkout refuses a second subscription with `409 subscription_exists`, so nothing is charged twice. Fixing it means carrying the account revision into the cached deny in `src/admission.ts`.
- **Slugs:** most mappings return `slug: "game-<uuid>"`, not a readable slug.
- **Python-urllib block** is a Cloudflare edge setting on workers.dev. A custom API domain with Browser Integrity Check off for `/v1/*` would remove it (see `docs/go-to-market.md`).
- **Production** first-call check needs a `gda_live_` key. It belongs in the release-3 gate: run the docs quick start against production once live billing is switched on.
