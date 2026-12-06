import type { ListingSource } from "../signup-source";
import { IGDB_URL } from "../catalog/attribution";
import { PRICE_ALERT_LIMITS } from "../alerts/limits";
import { PLANS, type Plan, type PlanId } from "../plans";
import { BATCH_IDS_MAX } from "../prices/read";
import { EXAMPLE_GAME } from "../public-api";
import { COMPANY, CONTACT_EMAIL, html, igdbGameLink, page, type SafeHtml } from "./html";
import { WINTER_SALE_PATH } from "./winter-sale";

/** Plans shown publicly: everything except TWO web's internal plan. */
export function publicPlans(): Plan[] {
  return Object.values(PLANS).filter((plan) => plan.id !== "internal");
}

const number = new Intl.NumberFormat("en-US");

/** A display price per plan, e.g. "$49 / month". Stripe may omit unavailable prices. */
export type PlanAmounts = Partial<Record<PlanId, string>>;

export interface PricingOptions {
  amounts: PlanAmounts;
  /** Self-serve signup is open on this deployment. */
  selfServe: boolean;
  /** Stripe Checkout is configured, so paid plans can be bought here. */
  checkout: boolean;
}

function planCta(plan: Plan, options: PricingOptions, upgrade?: string | null, listing: ListingSource | null = null): SafeHtml {
  if (plan.id === upgrade && (upgrade === "starter" || upgrade === "pro")) {
    return options.checkout
      ? html`<a id="plan-${plan.id}" class="button" href="/dashboard?plan=${plan.id}#upgrade">Upgrade to ${plan.name}</a>`
      : html`<a id="plan-${plan.id}" class="button" href="/contact">Ask about upgrading to ${plan.name}</a>`;
  }
  if (plan.id === "free" && options.selfServe) return html`<a class="button" href="/signup${listing ? `?source=${listing}` : ""}">Get a free key</a>`;
  if (!options.selfServe || !options.checkout) return html`<a class="button secondary" href="/contact">Contact us</a>`;
  return html`<a class="button" href="/signup?${listing ? `source=${listing}&` : ""}plan=${plan.id}">Choose ${plan.name}</a>`;
}

function monthlyPrice(plan: Plan, options: PricingOptions): string {
  if (plan.id === "free") return "$0 / month";
  return options.amounts[plan.id] ?? (options.selfServe && options.checkout ? "Monthly price shown at checkout" : "Contact us for pricing");
}

function priceAlertAllowance(plan: Plan): string {
  if (!plan.purchasable) return "—";
  const { subscriptions, deliveriesPerDay } = PRICE_ALERT_LIMITS[plan.id];
  return `${number.format(subscriptions)} rules per key and ${number.format(deliveriesPerDay)} events per key per day`;
}

function planCards(options: PricingOptions, listing: ListingSource | null = null): SafeHtml {
  return html`<div class="grid">${publicPlans().map(
    (plan) => html`<section class="card plan" aria-labelledby="plan-${plan.id}">
      <h3 id="plan-${plan.id}">${plan.name}</h3>
      <p class="price">${monthlyPrice(plan, options)}</p>
      <ul>
        <li>${number.format(plan.monthlyQuota)} requests a month per account</li>
        <li>${number.format(plan.requestsPerMinute)} requests a minute per key</li>
        <li>Prices, ranks and cross-store ID mappings</li>
        <li><a href="/docs#store-availability">Store-observed platforms</a></li>
        ${plan.entitlements.includes("regional_availability") ? html`<li><a href="/docs#store-availability">Regional availability and release dates</a></li>` : ""}
        <li><a href="/docs#price-history">${plan.priceHistoryDays === null ? "All recorded" : `${plan.priceHistoryDays} days of`} price history</a></li>
        ${plan.entitlements.includes("historical_lows") ? html`<li><a href="/docs#price-history">Dedicated store and game lows, including sale events</a></li>` : ""}
        ${plan.entitlements.includes("bulk_exports") ? html`<li><a href="/docs#bulk-exports">Bulk downloads of prices, ranks and store IDs</a></li>` : ""}
        ${plan.purchasable && html`<li><a href="/docs#price-alerts">Price-drop webhooks</a> with ${priceAlertAllowance(plan)}</li>`}
      </ul>
      ${planCta(plan, options, undefined, listing)}
    </section>`,
  )}</div>`;
}

function planComparison(options: PricingOptions, plans: readonly Plan[], upgrade?: string | null): SafeHtml {
  return html`<div class="plan-comparison" tabindex="0" role="region" aria-labelledby="plan-comparison">
    <table>
      <caption id="plan-comparison">Compare plans</caption>
      <thead><tr><th scope="col">Plan feature</th>${plans.map((plan) => html`<th scope="col">${plan.name}</th>`)}</tr></thead>
      <tbody>
        <tr><th scope="row">Monthly price</th>${plans.map((plan) => html`<td>${monthlyPrice(plan, options)}</td>`)}</tr>
        <tr><th scope="row">Requests per account per month</th>${plans.map((plan) => html`<td>${number.format(plan.monthlyQuota)}</td>`)}</tr>
        <tr><th scope="row">Requests per key per minute</th>${plans.map((plan) => html`<td>${number.format(plan.requestsPerMinute)}</td>`)}</tr>
        <tr><th scope="row"><a href="/docs#price-history">Price history</a></th>${plans.map((plan) => html`<td>${plan.priceHistoryDays === null ? "All recorded history" : `${plan.priceHistoryDays} days`}</td>`)}</tr>
        <tr><th scope="row"><a href="/docs#system-requirements">System requirements pilot</a></th>${plans.map((plan) => html`<td>${plan.entitlements.includes("system_requirements") ? "Included" : "Unavailable"}</td>`)}</tr>
        <tr><th scope="row"><a href="/docs#price-alerts">Price-drop webhooks</a></th>${plans.map((plan) => html`<td>${priceAlertAllowance(plan)}</td>`)}</tr>
        <tr><th scope="row">Get started</th>${plans.map((plan) => html`<td>${planCta(plan, options, upgrade)}</td>`)}</tr>
      </tbody>
    </table>
  </div>`;
}

const pollingExamples = [
  { title: "Hourly price watchlist", products: 120, regions: "US and UK", regionCount: 2, intervalHours: 1, historyDays: 7 },
  { title: "Two-hour storefront sync", products: 8_000, regions: "US, UK, Germany and Japan", regionCount: 4, intervalHours: 2, historyDays: 30 },
];

function planExamples(plans: readonly Plan[]): SafeHtml {
  const daysPerMonth = 31;
  const examples = pollingExamples.map(({ title, products, regions, regionCount, intervalHours, historyDays }) => {
    const batches = Math.ceil(products / BATCH_IDS_MAX);
    const peak = batches * regionCount;
    const pollsPerDay = 24 / intervalHours;
    const monthly = peak * pollsPerDay * daysPerMonth;
    const plan = plans.find((tier) => tier.monthlyQuota >= monthly && tier.requestsPerMinute >= peak
      && (tier.priceHistoryDays === null || tier.priceHistoryDays >= historyDays));
    return html`<section class="card">
      <h3>${title}</h3>
      <p>${number.format(products)} Steam products in ${regions}, with access to ${historyDays} days of recorded price history.</p>
      <ul>
        <li>${batches} batches per region × ${regionCount} regions = ${peak} requests per poll</li>
        <li>${peak} requests × ${pollsPerDay} polls per day × ${daysPerMonth} days = <strong>${number.format(monthly)} requests per month</strong></li>
        <li><strong>${peak} requests in the peak minute</strong></li>
      </ul>
      <p>Lowest eligible plan: <strong>${plan?.name ?? "Contact us for custom limits"}</strong></p>
    </section>`;
  });
  return html`<h2>Which plan fits your polling schedule?</h2>
    <p>These estimates use one API key and a ${daysPerMonth}-day UTC month. Each poll of <code>GET /v1/prices/steam?ids=…&amp;region=…</code> uses one request per batch of up to ${BATCH_IDS_MAX} products per region. Peak minute assumes all batches for a poll run in the same minute.</p>
    <div class="grid">${examples}</div>
    <p class="muted">Budget separately for retries, history lookups and other traffic. If you can use prices for all regions in one response, omit <code>region</code> from the batch request to reduce call volume.</p>`;
}

function sampleMapping(origin: string): SafeHtml {
  return html`<section class="card" aria-labelledby="sample">
    <h3 id="sample">Example: one game across stores</h3>
    <pre><code>curl -H "Authorization: Bearer $GDA_KEY" \\
  ${origin}/v1/games/external/steam/${EXAMPLE_GAME.steamAppId}

{
  "data": {
    "id": "…",
    "slug": "…",
    "igdb_url": "${EXAMPLE_GAME.igdbUrl}",
    "external_ids": { "steam": ["${EXAMPLE_GAME.steamAppId}"], "psn": ["…"], "xbox": ["…"], "igdb": ["…"] }
  }
}</code></pre>
    <p>${igdbGameLink(EXAMPLE_GAME.igdbUrl)}</p>
  </section>`;
}

export function landingPage(origin: string, options: PricingOptions, listing: ListingSource | null = null): Response {
  const tag = listing ? `?source=${listing}` : "";
  return page(
    {
      title: "Game Data API: official-store prices, ranks and cross-store IDs",
      description: "Official-store game prices and price history, Global popularity ranks and trend scores, and cross-store game ID mappings.",
      path: "/",
    },
    html`<h1>Game prices, ranks and store IDs in one API</h1>
    <p class="lead">Current prices and price history read from each store's own public pages, our Global popularity ranks and trend scores, and one ID that maps a game across Steam, GOG, Epic and more. JSON over HTTPS with a single API key.</p>
    <div class="actions">
      ${options.selfServe ? html`<a class="button" href="/signup${tag}">Get a free API key</a>` : html`<a class="button" href="/contact">Request access</a>`}
      <a class="button secondary" href="/docs${tag}">Read the docs</a>
    </div>
    <p><a href="${WINTER_SALE_PATH}">Steam Winter Sale developer guide</a></p>

    <h2>What you get</h2>
    <div class="grid">
      <section class="card"><h3>Store prices</h3><p>Current price, discount and currency per region, with the store named and linked on every price. Only from official stores: no keyshops.</p></section>
      <section class="card"><h3>Price history</h3><p>Recorded price changes and historical lows for stores and games.</p></section>
      <section class="card"><h3>Ranks and trends</h3><p>Our own Global popularity ranks and trend scores, plus a game's position on named official store charts.</p></section>
      <section class="card"><h3>Cross-store IDs</h3><p>Look a game up by any store's ID and get its IDs on every other store we match.</p></section>
    </div>

    <h2>Try it</h2>
    ${sampleMapping(origin)}

    <h2 id="pricing">Pricing</h2>
    ${planCards(options, listing)}
    <p class="muted">Data requests count against your key's per-minute limit and your account's monthly quota. Check both with <code>GET /v1/usage</code>, which is free and uses the separate account management limit.</p>`,
  );
}

export function pricingPage(options: PricingOptions, billingAvailable = false, upgrade?: string | null): Response {
  const plans = publicPlans();
  return page(
    { title: "Pricing · Game Data API", description: "Game Data API plans and limits.", path: "/pricing" },
    html`<h1>Pricing</h1>
    <p class="lead">Start free with an email address. Paid plans include price-drop webhooks and raise your monthly quota and per-key rate limit. Pro and Business include bulk exports. Paid plans renew monthly and can be cancelled at any time.</p>
    ${planComparison(options, plans, upgrade)}
    <p class="muted">Prices are in US dollars and exclude any sales tax, VAT or similar tax you may owe. We do not collect sales tax or VAT at Checkout. See the <a href="/terms">Terms</a>.</p>
    <p>All plans include store prices, ranks and cross-store ID mappings. Paid plans include <a href="/docs#price-history">dedicated historical lows and sale events</a>.</p>
    <p>Starter, Pro and Business include <a href="/docs/mcp">MCP access for AI agents</a>. REST and MCP share your plan's request limits.</p>
    ${planExamples(plans)}
    <h2>Questions</h2>
    <p><strong>Is the free plan enough to evaluate?</strong> Yes. Try prices, price history, ranks and store ID lookups with ${number.format(PLANS.free.monthlyQuota)} requests a month and no card.</p>
    <p><strong>How much do bulk exports cost?</strong> They're included with Pro and Business. Each link request and file download uses one request from your plan quota. See the <a href="/docs#steam-price-export">Steam price export recipe</a> for a runnable example and a request count comparison.</p>
    <p><strong>What counts as a request?</strong> Data calls count toward the monthly quota and per-key rate limit. Account, usage, key management and checkout calls are free and share a separate limit of 120 requests per minute per account.</p>
    <p><strong>What happens at the limit?</strong> The API answers <code>429</code> with <code>Retry-After</code>. Over the per-minute limit the code is <code>rate_limited</code>, and over the monthly quota it is <code>quota_exceeded</code>. Starting at 80% of monthly quota, Free and Starter data responses include <code>X-Quota-Upgrade</code>. For those plans, the <code>quota_exceeded</code> error links to pricing for the next plan. Requests over a limit are refused and incur no charge.</p>
    <p id="upgrade-from-free"><strong>How do I upgrade from Free?</strong> ${options.selfServe && options.checkout ? html`In the <a href="/dashboard">dashboard</a>, pick a plan and pay with Stripe Checkout.` : html`<a href="/contact">Contact us</a>; self-serve checkout is not open yet.`} Your keys stay the same and the new limits apply within seconds.</p>
    <p><strong>How do I manage my subscription?</strong> ${billingAvailable
      ? html`In the <a href="/dashboard">dashboard</a>, choose Manage billing and verify your account email. In Stripe you can update your payment method or cancel your renewal. If a Starter-to-Pro upgrade is available for your account, the dashboard offers it when you reach 80% of your monthly quota. <a href="/contact">Contact us</a> for other plan changes or help with billing.`
      : html`<a href="/contact">Contact us</a> to update your payment method, change plans, or cancel your renewal.`}
    Your paid access continues through the end of the current billing period, then your account moves to Free.</p>
    <p><strong>What data is included?</strong> Store prices and price history, our Global ranks and trend scores, and cross-store game ID mappings. IGDB's own data (names, descriptions, images, ratings) is not part of any plan; see <a href="/about">About</a>.</p>
    <p><strong>Need more?</strong> <a href="/contact">Contact us</a> for a custom contract.</p>`,
  );
}

export function aboutPage(): Response {
  return page(
    { title: "About · Game Data API", description: "Where Game Data API prices, ranks and game ID mappings come from, and how we credit IGDB.", path: "/about" },
    html`<h1>About</h1>
    <p>The Game Data API is run by ${COMPANY}, a Texas company. It sells data we build ourselves: store prices read from each store's own public pages, our price history and lows, our popularity ranks and trend scores, and our cross-store game ID mappings.</p>
    <h2>Sources and attribution</h2>
    <p>Every price names the store it came from and links to that store's page, with no affiliate tag. We read official stores only.</p>
    <p>Game IDs: <a href="${IGDB_URL}">IGDB.com</a>. We use IGDB to match games across stores. IGDB's own data (names, descriptions, images, ratings) is not part of any paid plan; an IGDB ID appears only as one key inside a mapping. Credit those IDs as “IDs: IGDB.com”. Wherever we show a game, we link to its IGDB page.</p>
    <p>Our ranks are computed by us. We do not resell Steam player counts, Steam review scores or Twitch data.</p>`,
  );
}

export function contactPage(): Response {
  return page(
    { title: "Contact · Game Data API", path: "/contact" },
    html`<h1>Contact</h1>
    <p>Email <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> for sales, custom limits, billing or support. For account questions, include your account ID (from the dashboard or <code>GET /v1/account</code>), never your API key.</p>
    <p>Publishers can request removal of a news summary at the same address. Use the subject “Publisher takedown” and include the official post URL, any alternate links, and your role with the publisher. We remove the content within two business days of receipt once we verify the request.</p>
    <p>${COMPANY}, Texas, USA.</p>
    <p>Game ID references are credited to <a href="${IGDB_URL}">IGDB.com</a>. See <a href="/about">About</a> for our data sources.</p>`,
  );
}

/** Update each effective date when its document changes. */
export const TERMS_EFFECTIVE = "2026-12-06";
export const PRIVACY_EFFECTIVE = "2026-12-05";
const contactLink = html`<a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a>`;

export function termsPage(): Response {
  return page(
    { title: "API Terms · Game Data API", description: "The terms for Game Data API accounts, API keys, plans and use of the data.", path: "/terms" },
    html`<h1>Game Data API Terms</h1>
    <p class="muted">Effective ${TERMS_EFFECTIVE}.</p>
    <p>These terms are between you and ${COMPANY}, a Texas limited liability company (“we”). By creating an account, using an API key or paying for a plan, you accept them on your own behalf or for the organisation you represent, and you confirm you are at least 18 and may bind it. The service is for businesses and developers, not for personal, family or household use. Our <a href="/privacy">Privacy Notice</a> explains how we handle account data.</p>
    <ol>
      <li><strong>Accounts and keys.</strong> Give a working email address. Your API keys are secret: do not share, publish or resell them. You are responsible for all use of your keys. We may rotate or revoke a key that is exposed or misused.</li>
      <li><strong>Plans and billing.</strong> The free plan costs nothing and has the limits shown on <a href="/pricing">/pricing</a>. Paid plans (Starter, Pro, Business) are billed monthly in advance through Stripe and renew automatically each month until you cancel. You may cancel at any time by emailing ${contactLink}. Where Manage billing is available in the <a href="/dashboard">dashboard</a>, verify your account email to update your payment method or cancel in Stripe. Cancellation takes effect at the end of the period you paid for. You keep paid access until then, and your account then moves to Free. We do not refund partial periods, except where the law requires. Prices are in US dollars and exclude any sales tax, VAT or similar tax you may owe on your purchase. We do not collect sales tax or VAT at Checkout, so you are responsible for any such tax that applies to you. We will give 30 days' notice by email before a price change applies to you. If a payment fails, we may move your account to the free plan or suspend it.</li>
      <li><strong>Licence.</strong> We grant a non-exclusive, non-transferable, revocable licence to use the data internally and to show it to end users inside your own products. You may not resell, sublicense or redistribute the data in bulk, offer a competing data API or dataset, or publish more than display-level excerpts. All rights not granted stay with us. Store names, game titles and logos belong to their owners.</li>
      <li><strong>Attribution.</strong> Show “Game data: Together We Own (togetherweown.com)” wherever the data appears. Pass through every field-level attribution we return, such as the store name and link on each price. Where you show an IGDB ID, credit it “IDs: IGDB.com” with a link to <a href="https://www.igdb.com">igdb.com</a>. Keep store links unmodified and do not add affiliate tags to links we return. We are not affiliated with or endorsed by any store, and you must not suggest that we or a store endorse you.</li>
      <li><strong>No re-identification.</strong> Do not try to identify, single out or contact any person behind an aggregate, combine our data with other data to that end, or work around our thresholds. If someone is identified by accident, delete the data and tell us within 72 hours.</li>
      <li><strong>Acceptable use.</strong> Obey the law. No cheating tools, no circumventing rate limits, no scraping our website, no misleading price claims, and do not present the data as coming from or endorsed by a store. No sharing keys across organisations to get around plan limits, and no load-testing or security testing without our written permission.</li>
      <li><strong>No warranty.</strong> THE SERVICE AND DATA ARE PROVIDED “AS IS” AND “AS AVAILABLE”, WITHOUT WARRANTY OF ANY KIND, INCLUDING MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, ACCURACY AND NON-INFRINGEMENT. We do not promise uptime unless a signed contract says so. Prices change; the store's checkout price wins. We are not liable for buying or pricing decisions.</li>
      <li><strong>Limit of liability.</strong> TO THE EXTENT THE LAW ALLOWS, NEITHER PARTY IS LIABLE FOR INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL OR PUNITIVE DAMAGES, OR LOST PROFITS, REVENUE OR DATA. OUR TOTAL LIABILITY IS LIMITED TO THE GREATER OF THE FEES YOU PAID US IN THE 12 MONTHS BEFORE THE CLAIM OR US$100. You will defend and indemnify us against third-party claims arising from your use of the data or breach of these terms.</li>
      <li><strong>Suspension and termination.</strong> We may suspend for breach, non-payment or a third-party objection. We may drop a data field or source on 30 days' notice, or at once if a source requires it. You may stop using the service and ask us to close your account at any time. On termination your licence ends; delete bulk copies within 30 days. Sections 3 (rights reserved), 5, 7, 8 and 11 survive.</li>
      <li><strong>Changes.</strong> We will email you and post the new version here at least 30 days before a material change takes effect. Using the service after that date means you accept it; if you don't, cancel before then.</li>
      <li><strong>General.</strong> Texas law applies, without its conflict-of-law rules; courts in Bell County, Texas have exclusive venue. These terms, the pricing page and any signed order form are the whole agreement; a signed order form wins if they conflict. You may not assign these terms without our consent. Notices to us: ${contactLink}.</li>
    </ol>`,
  );
}

export function privacyPage(): Response {
  return page(
    { title: "Privacy Notice · Game Data API", path: "/privacy" },
    html`<h1>Game Data API Privacy Notice</h1>
    <p class="muted">Effective ${PRIVACY_EFFECTIVE}.</p>
    <p>${COMPANY} (Texas, USA) runs the Game Data API and decides how this data is used. This notice covers developer accounts and visits to this site. The API data itself (prices, ranks, game ID mappings) contains no personal data.</p>
    <h2>What we keep and why</h2>
    <ul>
      <li><strong>Email address</strong>: to send sign-in links and service, security and billing notices. We do not send marketing email. Kept while your account exists.</li>
      <li><strong>Account and keys</strong>: plan, status, limits, key names and the last 4 characters of each key. Keys are stored only as a one-way hash; we cannot show a key again. Kept while your account exists.</li>
      <li><strong>Sign-in links</strong>: the address, and one-way hashes of the link, of a random browser ID and (keyed, so they can't be reversed from a database copy) of your IP address and its network, used to cap sign-ups per network. Links expire after 30 minutes; records are deleted from our database by the first hourly cleanup after they are 2 days old (database backups keep them up to 30 days longer). If you used a link tagged with a developer listing channel, the link record also holds that channel and is deleted with it at the same cleanup.</li>
      <li><strong>Usage counters</strong>: data requests per key in the current minute, data requests per account in the current month, and management requests per account per minute, to enforce your plan's limits and prevent abuse. They reset each minute and each month.</li>
      <li><strong>Usage records</strong> for each request made with an API key: account and key ID, time, method, route, result and HTTP status, request ID, our gateway's processing time, whether it counted toward your quota, and the Cloudflare location that served it, to show your usage and detect abuse. Kept up to 3 months.</li>
      <li><strong>Signup analytics</strong>: your account records the signup day, whether you signed up from the Steam Winter Sale guide, the developer listing channel you signed up from (only when you came through a tagged link), and whether you made a successful data request or started a paid plan. We use these details to measure and improve sign-up and keep them while your account exists. We also keep anonymous daily counts of signup attempts, in total and for each listing channel; they are not linked to any email address or account.</li>
      <li><strong>IP address</strong>: used to rate-limit sign-up and requests. We do not store the address itself in our database, only the keyed hashes on sign-in link records described above; Cloudflare's logs, including our Worker request logs, may hold it for up to 7 days.</li>
      <li><strong>Site performance</strong>: Cloudflare Web Analytics measures page visits and browser performance using a cookie-free beacon.</li>
      <li><strong>Billing</strong>: Stripe handles payment. When you start a checkout we send Stripe your email address and account ID to set up your Stripe customer. We keep the Stripe customer and subscription IDs and a record of each checkout and billing event, never card details. Stripe uses your payment details under its own privacy policy (<a href="https://stripe.com/privacy">stripe.com/privacy</a>). We keep billing records while your account exists. When you ask us to close your account, we delete them except what tax law requires us to keep.</li>
    </ul>
    <h2>Cookies</h2>
    <p>Two strictly necessary cookies, set only during sign-up and sign-in: one protects the form against forged requests, one ties a sign-in link to the browser that asked for it. Both expire after 1 hour. No analytics or advertising cookies.</p>
    <h2>Who processes it</h2>
    <p>Cloudflare (hosting, database, email delivery, site performance) and Stripe (payments). We do not sell or share your personal information for advertising, and we disclose it otherwise only when the law requires.</p>
    <h2>Where it is stored</h2>
    <p>In the United States and on Cloudflare's global network. If you are outside the US, your data is transferred there to provide the service you signed up for.</p>
    <h2>Your rights</h2>
    <p>Email ${contactLink} to get a copy of your data, correct it, or delete your account. Depending on where you live (for example the EU, UK or California), you may also object to or restrict processing and complain to your data-protection authority. We answer within 30 days and will not treat you differently for asking. Legal basis (EU/UK): performing our contract with you, and our legitimate interests in security, abuse prevention and measuring and improving sign-up.</p>
    <h2>Children</h2>
    <p>The service is not for anyone under 18.</p>
    <h2>Changes</h2>
    <p>We will email account holders about material changes before they take effect.</p>
    <h2>Contact</h2>
    <p>${COMPANY}, 709 Stewart St, Killeen, TX 76541, USA · ${contactLink}</p>`,
  );
}
