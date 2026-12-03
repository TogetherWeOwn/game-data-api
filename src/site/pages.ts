import { IGDB_URL } from "../catalog/attribution";
import { PLANS, type Plan, type PlanId } from "../plans";
import { COMPANY, CONTACT_EMAIL, EXAMPLE_GAME, html, igdbGameLink, page, type SafeHtml } from "./html";

/** Plans shown publicly: everything except TWO web's internal plan. */
export function publicPlans(): Plan[] {
  return Object.values(PLANS).filter((plan) => plan.id !== "internal");
}

const number = new Intl.NumberFormat("en-US");

/** A display price per plan, e.g. "$49 / month". Missing means "shown at checkout". */
export type PlanAmounts = Partial<Record<PlanId, string>>;

export interface PricingOptions {
  amounts: PlanAmounts;
  /** Self-serve signup is open on this deployment. */
  selfServe: boolean;
  /** Stripe Checkout is configured, so paid plans can be bought here. */
  checkout: boolean;
}

function planCta(plan: Plan, options: PricingOptions): SafeHtml {
  if (plan.id === "free" && options.selfServe) return html`<a class="button" href="/signup">Get a free key</a>`;
  if (!options.selfServe || !options.checkout) return html`<a class="button secondary" href="/contact">Contact us</a>`;
  return html`<a class="button" href="/signup?plan=${plan.id}">Choose ${plan.name}</a>`;
}

function planCards(options: PricingOptions): SafeHtml {
  return html`<div class="grid">${publicPlans().map(
    (plan) => html`<section class="card plan" aria-labelledby="plan-${plan.id}">
      <h3 id="plan-${plan.id}">${plan.name}</h3>
      <p class="price">${plan.id === "free" ? "$0" : options.amounts[plan.id] ?? (options.selfServe && options.checkout ? "Price shown at checkout" : "Contact us for pricing")}</p>
      <ul>
        <li>${number.format(plan.monthlyQuota)} requests a month</li>
        <li>${number.format(plan.requestsPerMinute)} requests a minute per key</li>
        <li>Prices, price history, ranks and cross-store ID mappings</li>
      </ul>
      ${planCta(plan, options)}
    </section>`,
  )}</div>`;
}

function sampleMapping(origin: string): SafeHtml {
  return html`<section class="card" aria-labelledby="sample">
    <h3 id="sample">Example: one game across stores</h3>
    <pre><code>curl -H "Authorization: Bearer $GDA_KEY" \\
  ${origin}/v1/games/external/steam/${EXAMPLE_GAME.steamAppId}

{
  "data": {
    "id": "…",
    "slug": "${EXAMPLE_GAME.slug}",
    "external_ids": { "steam": ["${EXAMPLE_GAME.steamAppId}"], "gog": ["…"], "igdb": ["…"] }
  }
}</code></pre>
    <p>${igdbGameLink(EXAMPLE_GAME.igdbUrl)}</p>
  </section>`;
}

export function landingPage(origin: string, options: PricingOptions): Response {
  return page(
    {
      title: "Game Data API: official-store prices, ranks and cross-store IDs",
      description: "Official-store game prices and price history, Global popularity ranks and trend scores, and cross-store game ID mappings.",
      path: "/",
    },
    html`<h1>Game prices, ranks and store IDs in one API</h1>
    <p class="lead">Current prices and price history read from each store's own public pages, our Global popularity ranks and trend scores, and one ID that maps a game across Steam, GOG, Epic and more. JSON over HTTPS with a single API key.</p>
    <div class="actions">
      ${options.selfServe ? html`<a class="button" href="/signup">Get a free API key</a>` : html`<a class="button" href="/contact">Request access</a>`}
      <a class="button secondary" href="/docs">Read the docs</a>
    </div>

    <h2>What you get</h2>
    <div class="grid">
      <section class="card"><h3>Store prices</h3><p>Current price, discount and currency per region, with the store named and linked on every price. Only from official stores: no keyshops.</p></section>
      <section class="card"><h3>Price history</h3><p>Every price change we have seen, historical lows and per-store lows, built by us.</p></section>
      <section class="card"><h3>Ranks and trends</h3><p>Our own Global popularity ranks and trend scores, plus a game's position on named official store charts.</p></section>
      <section class="card"><h3>Cross-store IDs</h3><p>Look a game up by any store's ID and get its IDs on every other store we match.</p></section>
    </div>

    <h2>Try it</h2>
    ${sampleMapping(origin)}

    <h2 id="pricing">Pricing</h2>
    ${planCards(options)}
    <p class="muted">Every request counts once against your key's per-minute limit and your account's monthly quota. Check both at any time with <code>GET /v1/usage</code>, which is free.</p>`,
  );
}

export function pricingPage(options: PricingOptions): Response {
  return page(
    { title: "Pricing · Game Data API", description: "Game Data API plans and limits.", path: "/pricing" },
    html`<h1>Pricing</h1>
    <p class="lead">Start free. Upgrade when you need more requests. Plans renew monthly and you can cancel at any time.</p>
    ${planCards(options)}
    <h2>Questions</h2>
    <p><strong>What counts as a request?</strong> Every authenticated API call except <code>GET /v1/usage</code> and starting a checkout, so you can always check usage and upgrade.</p>
    <p><strong>What happens at the limit?</strong> You get <code>429</code> with <code>Retry-After</code>. Nothing is billed beyond your plan.</p>
    <p><strong>Need more?</strong> <a href="/contact">Contact us</a> for a custom contract.</p>`,
  );
}

export function aboutPage(): Response {
  return page(
    { title: "About · Game Data API", path: "/about" },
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
    <p>Email <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> for sales, custom limits, billing or support. Include your account ID (from the dashboard or <code>GET /v1/account</code>), never your API key.</p>
    <p>${COMPANY}, Texas, USA.</p>`,
  );
}

const DRAFT_NOTICE = html`<p class="notice" role="note"><strong>Draft.</strong> This text is a draft under legal review and is not yet final. It does not yet bind you or us.</p>`;

export function termsPage(): Response {
  return page(
    { title: "API Terms (draft) · Game Data API", path: "/terms" },
    html`<h1>Game Data API Terms (draft)</h1>
    ${DRAFT_NOTICE}
    <p>These terms are between you and ${COMPANY}, a Texas limited liability company. Texas law applies, with venue in Bell County, Texas. The service is for businesses and developers.</p>
    <ol>
      <li><strong>Keys.</strong> Your API keys are secret. Do not share or resell them. You are responsible for every use of your keys. We may rotate or revoke a key.</li>
      <li><strong>Billing.</strong> Paid plans are billed monthly through Stripe and renew until cancelled. Cancelling takes effect at the end of the paid period. Partial periods are not refunded. Taxes are added where required.</li>
      <li><strong>Licence.</strong> We grant a non-exclusive, non-transferable, revocable licence to use the data internally and to show it to end users inside your own products. You may not resell, sublicense or redistribute the data in bulk, offer a competing data API or dataset, or publish more than display-level excerpts.</li>
      <li><strong>Attribution.</strong> Show “Game data: Together We Own (togetherweown.com)” wherever the data appears, and pass through every field-level attribution we return, such as the store name on each price. Keep store links unmodified and do not add affiliate tags to links we return.</li>
      <li><strong>No re-identification.</strong> Do not try to identify, single out or contact any person behind an aggregate, combine our data with other data to that end, or work around our thresholds. If someone is identified by accident, delete the data and tell us within 72 hours.</li>
      <li><strong>Acceptable use.</strong> Obey the law. No cheating tools, no circumventing rate limits, no scraping our website, no misleading price claims, and do not present the data as coming from or endorsed by a store.</li>
      <li><strong>Accuracy.</strong> The data is provided as is, without warranty. Prices change; the store's checkout price wins. We are not liable for buying decisions.</li>
      <li><strong>Liability.</strong> Our liability is capped at the fees you paid in the prior 12 months. You indemnify us for your misuse of the service.</li>
      <li><strong>Suspension and termination.</strong> We may suspend for breach, non-payment or a third-party objection. We may drop a data field or source on 30 days' notice, or at once if a source requires it. After termination, delete bulk copies within 30 days.</li>
      <li><strong>Changes.</strong> We give 30 days' notice of material changes.</li>
    </ol>`,
  );
}

export function privacyPage(): Response {
  return page(
    { title: "Privacy (draft) · Game Data API", path: "/privacy" },
    html`<h1>Game Data API Privacy Notice (draft)</h1>
    ${DRAFT_NOTICE}
    <p>${COMPANY} (Texas, USA) runs the Game Data API. This notice covers developer accounts on this site.</p>
    <h2>What we keep</h2>
    <ul>
      <li><strong>Your email address</strong>, to send sign-in links and service or billing notices.</li>
      <li><strong>Your account and keys</strong>: plan, status and limits. Keys are stored only as a one-way hash; we cannot show a key again.</li>
      <li><strong>Usage records</strong> per key: time, route, status and the Cloudflare location that served it, to enforce limits and show you your usage.</li>
      <li><strong>Billing</strong> is handled by Stripe. We keep the Stripe customer and subscription IDs, never card details.</li>
    </ul>
    <p>We do not sell your personal information. Our processors are Cloudflare (hosting, email delivery) and Stripe (payments).</p>
    <h2>Your choices</h2>
    <p>Email <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> to get a copy of your data or to delete your account.</p>`,
  );
}
