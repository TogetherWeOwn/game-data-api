import { PLANS } from "../plans";
import { WINTER_SALE_SIGNUP_SOURCE } from "../signup-source";
import { html, page } from "./html";
import { POSTMAN_QUICKSTART_PATH } from "./postman";

export const WINTER_SALE_PATH = "/steam-winter-sale";

const steamworks = "https://partner.steamgames.com/doc/marketing/upcoming_events/2026_winter_sale";
const appId = "1245620";
const steamStore = `https://store.steampowered.com/app/${appId}/`;
const pricePath = `/v1/prices/steam/${appId}?region=us`;

export function winterSalePage(origin: string, { selfServe, checkout, live }: { selfServe: boolean; checkout: boolean; live: boolean }): Response {
  const response = page(
    {
      title: "Steam Winter Sale 2026 for developers · Game Data API",
      description: "Verify a Steam US price with one Free API request and use Starter to query observed Winter Sale lows.",
      path: WINTER_SALE_PATH,
    },
    html`<h1>Build for the Steam Winter Sale</h1>
    <p class="lead">Check a Steam price from your server with one Free API request. Use Starter to compare it with the lowest sale price we observed.</p>
    <p><a href="${steamworks}">Steamworks schedule</a> · <time datetime="2026-12-17T18:00:00Z">December 17, 2026 at 18:00 UTC</time> to <time datetime="2027-01-04T18:00:00Z">January 4, 2027 at 18:00 UTC</time></p>
    <div class="actions">
      ${selfServe ? html`<a class="button" href="/signup?source=${WINTER_SALE_SIGNUP_SOURCE}">Get a free API key</a>` : html`<a class="button" href="/contact">Request access</a>`}
      ${selfServe && checkout && html`<a class="button secondary" href="/signup?plan=starter&source=${WINTER_SALE_SIGNUP_SOURCE}">Choose Starter</a>`}
      <a class="button secondary" href="#sale-lows">Jump to Starter sale lows</a>
    </div>
    <p><a href="${POSTMAN_QUICKSTART_PATH}" download>Download the Steam Sale Postman collection</a>. Import it in Postman and set <code>apiKey</code> locally.</p>
    ${!selfServe && html`<p>Contact us for a Free key while self-serve signup is closed.</p>`}

    <h2>Check one Steam price on Free</h2>
    <figure class="card price-sample">
      <figcaption>Sample observation from the <a href="${steamStore}">Steam US store for Elden Ring</a></figcaption>
      <p><strong>US $59.99</strong> on <time datetime="2026-12-05">December 5, 2026</time>. The request below returns the latest tracked price.</p>
    </figure>
    <ol>
      <li>Sign up with your email and open the sign-in link in the same browser. Save your API key as <code>GDA_KEY</code> in your server environment.</li>
      <li>Run the request below once. Free includes ${PLANS.free.monthlyQuota.toLocaleString("en-US")} requests a month and ${PLANS.free.requestsPerMinute} per key per minute. No card is required.</li>
      <li>If <code>prices[0].status</code> is <code>priced</code>, divide <code>price.finalMinor</code> by 10 to the power of <code>price.exponent</code> and display it in <code>price.currency</code>. Credit Steam with <code>provenance.storeUrl</code> and include <code>checkedAt</code>.</li>
    </ol>
    <pre tabindex="0" role="region" aria-label="Free Steam price curl command"><code>curl -fsS -H "Authorization: Bearer $GDA_KEY" \\
  '${origin}${pricePath}'</code></pre>
    <p><a href="/docs#get-v1-prices-store-productid">Current price endpoint reference</a></p>

    <h2 id="sale-lows">Compare observed lows with Starter</h2>
    <p><a href="/docs/coverage#sale-lows">Compare Steam lows in the US and Great Britain</a> with a Starter, Pro or Business key. The script uses two requests to preview all-recorded and rolling 90-day lows now or add the observed Winter Sale low after the sale starts.</p>
    <p><a href="/docs#get-v1-prices-store-productid-lows">Starter historical-lows endpoint and examples</a> · <a href="/pricing#upgrade-from-free">How to upgrade from Free</a></p>`,
  );
  if (!live) response.headers.set("X-Robots-Tag", "noindex");
  return response;
}
