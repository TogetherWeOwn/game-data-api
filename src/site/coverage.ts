import { HISTORICAL_LOWS_UPGRADE_ANCHOR } from "../api-errors";
import { MAX_MAPPING_BATCH_IDS } from "../catalog/model";
import { ALL_REGIONS } from "../offers/stores";
import { EXAMPLE_GAME, STEAM_WINTER_SALE_2026 } from "../public-api";
import { html, page, type SafeHtml } from "./html";
import { MAPPING_IMPORT_SCRIPT } from "./mapping-import";
import type { storeLaunchState } from "./status";

function recipe(origin: string): string {
  return `const origin = ${JSON.stringify(origin)};
const supportedMarkets = ${JSON.stringify([...ALL_REGIONS].sort())};
const key = process.env.GDA_KEY;
const [marketList = "", ...inputs] = process.argv.slice(2);
const markets = [...new Set(marketList.toLowerCase().split(","))];
const products = [...new Set(inputs)];

if (!key) throw new Error("Set GDA_KEY in your shell first.");
if (markets.length > 5 || markets.some((market) => !supportedMarkets.includes(market))) {
  throw new Error("Choose 1–5 comma-separated markets from: " + supportedMarkets.join(", "));
}
if (products.length < 1 || products.length > 5 ||
    products.some((product) => !/^[a-z0-9]+:[^,\\s]+$/.test(product))) {
  throw new Error("Pass 1–5 store:productId arguments without spaces or commas.");
}

let requests = 0;
async function get(path, missingCode) {
  requests++;
  const response = await fetch(origin + path, {
    headers: { Authorization: "Bearer " + key },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json().catch(() => null);
  if (missingCode && response.status === 404 && body?.error?.code === missingCode) return null;
  if (!response.ok || body === null) {
    throw new Error("HTTP " + response.status + " " + (body?.error?.message ?? path) +
      " (request " + response.headers.get("X-Request-Id") + ")");
  }
  return body;
}

const catalogIds = new Map();
const byStore = new Map();
for (const product of products) {
  const separator = product.indexOf(":");
  const store = product.slice(0, separator);
  const id = product.slice(separator + 1);
  const game = await get("/v1/games/external/" + store + "/" + encodeURIComponent(id), "game_not_found");
  if (game) catalogIds.set(product, game.data.id);
  if (!byStore.has(store)) byStore.set(store, []);
  byStore.get(store).push(id);
}

const rows = [];
for (const [store, ids] of byStore) {
  const query = new URLSearchParams({ ids: ids.join(",") });
  const batch = await get("/v1/prices/" + store + "?" + query);
  for (const { productId, prices, error } of batch.items) {
    const product = store + ":" + productId;
    if (error && error !== "not_tracked") throw new Error(product + " " + error);
    for (const market of markets) {
      const observation = prices?.find((price) => price.region === market);
      const money = observation?.price;
      let result = "untracked";
      if (observation?.status === "stale") result = "stale";
      else if (observation?.status === "priced" && Number.isSafeInteger(money?.finalMinor)) result = "usable";
      else if (observation) result = "null price";
      rows.push({ product, market, catalogId: catalogIds.get(product) ?? "unmapped",
        result, currency: money?.currency ?? "", finalMinor: money?.finalMinor ?? "",
        exponent: money?.exponent ?? "", checkedAt: observation?.checkedAt ?? "" });
    }
  }
}

console.log("Mapped products: " + catalogIds.size + "/" + products.length);
console.table(markets.map((market) => {
  const ratio = (result) => rows.filter((row) => row.market === market && row.result === result).length +
    "/" + products.length;
  return { market, usable: ratio("usable"), stale: ratio("stale"), nullPrice: ratio("null price"),
    untracked: ratio("untracked") };
}));
console.table(rows);
console.log("Data requests: " + requests);
`;
}

function saleRecipe(origin: string): string {
  return `const origin = ${JSON.stringify(origin)};
const key = process.env.GDA_KEY;
const [appId, event] = process.argv.slice(2);
if (!key || !appId) {
  throw new Error("Set GDA_KEY and pass a Steam app ID, followed by an optional sale event ID.");
}

const report = [];
for (const region of ["us", "gb"]) {
  const query = new URLSearchParams({ region });
  if (event) query.set("event", event);
  const response = await fetch(origin + "/v1/prices/steam/" + encodeURIComponent(appId) + "/lows?" + query, {
    headers: { Authorization: "Bearer " + key },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json().catch(() => null);
  const code = body?.error?.code;
  const requestId = response.headers.get("X-Request-Id");
  const retryAfter = response.headers.get("Retry-After");
  if (response.status === 404 && code === "not_tracked") {
    report.push({ region, status: code, ...(requestId ? { requestId } : {}) });
    continue;
  }
  if (!response.ok || body === null) {
    const detail = code ? code + ": " + body.error.message : "Unable to read price lows";
    const headers = [requestId && "X-Request-Id=" + requestId, retryAfter && "Retry-After=" + retryAfter].filter(Boolean);
    let message = region.toUpperCase() + " HTTP " + response.status + " " + detail;
    if (headers.length) message += " (" + headers.join(", ") + ")";
    if (response.status === 403 && code === "entitlement_required") {
      message += "\\nUpgrade to Starter and rerun this command with the same GDA_KEY: " + origin + "/docs#${HISTORICAL_LOWS_UPGRADE_ANCHOR}";
    }
    if (response.status === 404 && code === "sale_event_not_found" && event === "${STEAM_WINTER_SALE_2026.id}") {
      message += Date.now() < Date.parse("${STEAM_WINTER_SALE_2026.startsAt}")
        ? "\\nThe Steam Winter Sale opens at ${STEAM_WINTER_SALE_2026.startsAt}. Omit the event ID to preview historical lows."
        : "\\nThe Steam Winter Sale opened at ${STEAM_WINTER_SALE_2026.startsAt} and is not available yet. Retry in a few minutes.";
    }
    throw new Error(message);
  }
  const currencies = body.currencies.map(({ currency, exponent, allTime, days90, saleEvent }) => {
    const history = { currency, exponent, allTime, days90 };
    if (!event) return history;
    const low = saleEvent?.low;
    return { ...history, saleEvent,
      saleMinusAllTimeMinor: low == null ? null : low.finalMinor - allTime.finalMinor,
      saleMinusDays90Minor: low == null || days90 === null ? null : low.finalMinor - days90.finalMinor,
    };
  });
  report.push({ region, currencies });
}
console.log(JSON.stringify({ appId, event: event || null, markets: report }, null, 2));
`;
}

/** Which stores answer with current prices today. Falls back to a pointer when the health read is unavailable. */
function storeLaunch(launch: ReturnType<typeof storeLaunchState> | null, statusOpen: boolean): SafeHtml {
  const statusLink = statusOpen && html` See <a href="/status">service status</a> for freshness.`;
  if (launch === null) {
    return html`<p>The list of live stores is unavailable right now.${statusOpen ? html` Check <a href="/status">service status</a> for the current list.` : ""}</p>`;
  }
  const list = (stores: string[]) => stores.length ? html`<ul>${stores.map((store) => html`<li><code>${store}</code></li>`)}</ul>` : html`<p>None.</p>`;
  return html`<p>Not every store in the API is live yet. A store goes live after its price checks pass six runs in a row.${statusLink}</p>
  <h3 id="live-stores">Live stores</h3>${list(launch.live)}
  <h3 id="awaiting-stores">Awaiting launch</h3>${list(launch.awaiting)}`;
}

export function coveragePage(origin: string, launch: ReturnType<typeof storeLaunchState> | null, statusOpen: boolean): Response {
  return page({
    title: "Check catalog and price coverage · Game Data API",
    description: "Check catalog and price coverage, compare observed sale lows, or import a Pro store ID mapping snapshot.",
    path: "/docs/coverage",
    // A failed health read must not be cached as "unavailable".
    cache: launch === null ? "no-store" : "public",
  }, html`<h1>Check catalog and price coverage</h1>
  <p class="lead">Use a Free key to see which of your store products map to the catalog and which have current prices in your target markets.</p>
  <h2 id="store-launch">Which stores are live</h2>
  ${storeLaunch(launch, statusOpen)}
  <h2>Run a sample</h2>
  <ol>
    <li><a href="/signup">Get a Free key</a> and set <code>GDA_KEY</code> in your shell as shown in the <a href="/docs#quick-start">quick start</a>.</li>
    <li>Copy the script below into <code>coverage.mjs</code>. Run it with Node.js 24 or later. Replace the sample IDs with up to five official store product IDs in <code>store:productId</code> form, and choose up to five API region codes.</li>
  </ol>
  <pre><code>node coverage.mjs us,gb steam:1245620 steam:105600</code></pre>
  <p>The script makes one mapping request per distinct input and one price batch per distinct store, for at most 10 data requests. The batch returns all tracked regions and the script selects your markets. Check current Free limits on the <a href="/pricing">pricing page</a>.</p>
  <figure>
    <figcaption id="coverage-script">coverage.mjs</figcaption>
    <pre role="region" aria-labelledby="coverage-script" tabindex="0"><code>${recipe(origin)}</code></pre>
  </figure>
  <h2>Read the report</h2>
  <p><strong>Mapped products</strong> divides the number of submitted store IDs with a catalog match by the number of distinct submitted store IDs. Multiple store IDs can map to the same catalog game. The price check uses the exact products you submitted, including unmapped ones.</p>
  <p>Each market uses the same denominator of distinct submitted products. Every product in that market falls into one of these categories.</p>
  <dl>
    <dt>Usable</dt><dd>A current amount, including zero. The report keeps <code>finalMinor</code>, <code>exponent</code> and <code>currency</code> together. Divide the amount by 10 to the power of the exponent and compare only within a currency.</dd>
    <dt>Stale</dt><dd>The API marked the observation stale and withheld the amount. Use <code>checkedAt</code> to see when it was last confirmed.</dd>
    <dt>Null price</dt><dd>A tracked observation has no usable amount, for example when the store marks the product unavailable.</dd>
    <dt>Untracked</dt><dd>The price batch returned no observation for that product in that market. This includes markets the store does not cover.</dd>
  </dl>
  <p>Invalid IDs, auth failures, rate limits and other unexpected errors stop the script so they cannot appear as coverage gaps.</p>
  <p>API reference for <a href="/docs#get-v1-games-external-provider-externalid">external-ID lookup</a> and <a href="/docs#get-v1-prices-store">store price batches</a>.</p>
  <h2 id="sale-lows">Compare observed lows during a sale</h2>
  <p>Use a Starter, Pro or Business key as <code>GDA_KEY</code>. Run the coverage check above with <code>us,gb steam:${EXAMPLE_GAME.steamAppId}</code> to see which markets have a usable current price. Historical lows can still be available when today's price is stale or unavailable.</p>
  <p>Already have a Free key? Open the <a href="/dashboard?plan=starter">Starter upgrade in the dashboard</a>, load your existing key and choose Starter to continue to Stripe Checkout. When the dashboard shows Starter, rerun the same command with the same <code>GDA_KEY</code>. See the <a href="/docs#${HISTORICAL_LOWS_UPGRADE_ANCHOR}">historical lows upgrade guide</a> for help.</p>
  <p>Save the script as <code>sale-lows.mjs</code> and run it on Node.js 24 or later. A complete run makes one <a href="/docs#get-v1-prices-store-productid-lows">product lows</a> request per market. A Free key gets <code>403 entitlement_required</code> with the upgrade guide. You can substitute another Steam app ID or a started Steam sale event ID.</p>
  <p>Run it now with just the app ID to see each market’s all-recorded and rolling 90-day lows. The script omits sale results in this preview because the API defaults to the most recent started event.</p>
  <pre role="region" aria-label="Preview the historical lows" tabindex="0"><code>node sale-lows.mjs ${EXAMPLE_GAME.steamAppId}</code></pre>
  <p>Add <code>steam-winter-2026</code> from December 17, 2026 at 18:00 UTC to include the Winter Sale low. For the full schedule and a Free current-price check, see the <a href="/steam-winter-sale">Steam Winter Sale developer guide</a>.</p>
  <pre role="region" aria-label="Run the Winter Sale comparison" tabindex="0"><code>node sale-lows.mjs ${EXAMPLE_GAME.steamAppId} steam-winter-2026</code></pre>
  <figure>
    <figcaption id="sale-lows-script">sale-lows.mjs</figcaption>
    <pre role="region" aria-labelledby="sale-lows-script" tabindex="0"><code>${saleRecipe(origin)}</code></pre>
  </figure>
  <p>Read each market and currency as its own comparison. A zero <code>saleMinusAllTimeMinor</code> means the observed sale low matches the all-recorded low. A positive value shows how far above it the sale low is. <code>saleMinusDays90Minor</code> compares the sale low with the rolling 90-day low when both exist. Both history benchmarks include qualifying observations from the current sale. Keep the currency and exponent with the amount. US prices are in USD and Great Britain prices are in GBP, with no conversion or ranking across markets.</p>
  <p>Keep each low's <code>storeName</code>, untagged <code>storeUrl</code> and <code>observedAt</code> when you display it. We use prices collected directly from public storefronts and exclude affiliate-feed and keyed Steam Web API prices. An observation can predate the sale if its discount was still in effect at the opening. During an active sale the low reflects observations collected so far.</p>
  <p><code>saleEvent.low: null</code> means we have no qualifying discount in that currency for the event. An empty <code>currencies</code> array means the product has public history in that market but no qualifying priced observation. <code>not_tracked</code> means there is no public history for that product in that market. An unknown or future event returns <code>sale_event_not_found</code> and stops the script.</p>
  <p>For the changes behind an observation, use <a href="/docs#get-v1-prices-store-productid-history">price history</a> for the same product and region. See <a href="/docs#price-history">history windows and all-recorded lows</a> for the difference between the changes your plan returns and the periods the lows summarize.</p>
  <h2 id="mapping-import">Import a Pro mapping snapshot</h2>
  <p>Use <a href="/docs#post-v1-games-mappings">batch lookup</a> on Starter for up to ${MAX_MAPPING_BATCH_IDS} store IDs per request when you need current catalog mappings for a known list. For recurring joins across a large catalog, import the Pro or Business mapping snapshot into a local SQLite database. Look up products by <code>(store, store_product_id)</code> and join on <code>game_id</code>. Several product IDs can share a game ID. No matching row means the product was absent from that snapshot.</p>
  <ol>
    <li>Use the <a href="/docs#bulk-exports">bulk export instructions</a> with <code>GET /v1/exports/mappings</code>. Save the ready HTTP 200 JSON as <code>mappings-link.json</code> and <a href="/docs#get-v1-exports-dataset-snapshot">download its signed file</a> as <code>mappings.ndjson</code> using the same API key. Keep the link JSON private because it contains the signed URL.</li>
    <li>Copy the script below to <code>import-mappings.mjs</code> and run it with Node.js 24 or later. Use a dedicated local SQLite file for the index.</li>
  </ol>
  <pre role="region" aria-label="Run the mapping import" tabindex="0"><code>node import-mappings.mjs mappings-link.json mappings.ndjson mappings.sqlite</code></pre>
  <figure>
    <figcaption id="mapping-import-script">import-mappings.mjs</figcaption>
    <pre role="region" aria-labelledby="mapping-import-script" tabindex="0"><code>${MAPPING_IMPORT_SCRIPT}</code></pre>
  </figure>
  <p>The importer streams rows into one transaction and checks the downloaded byte and row counts against the ready response. A malformed row, duplicate store key or truncated download rolls back the import and preserves the previous index. On success it prints the snapshot's <code>as_of</code> and <code>age_hours</code>.</p>
  <p>For example, query the <code>mappings</code> table for a Steam product in SQLite. Bind both values when looking up IDs from your application. Trim whitespace and use the exact store ID as a string. Steam and GOG IDs use positive decimal strings without leading zeros.</p>
  <pre role="region" aria-label="Look up a local mapping in SQLite" tabindex="0"><code>SELECT game_id FROM mappings WHERE store = 'steam' AND store_product_id = '${EXAMPLE_GAME.steamAppId}';</code></pre>
  <div class="plan-comparison" role="region" aria-labelledby="mapping-requests-caption" tabindex="0">
    <table>
      <caption id="mapping-requests-caption">Requests measured on an isolated local catalog fixture</caption>
      <thead><tr><th scope="col">Distinct IDs checked</th><th scope="col">Starter batch requests</th><th scope="col">Pro ready snapshot requests</th></tr></thead>
      <tbody>
        <tr><th scope="row">20</th><td>1</td><td>2 for a fresh import</td></tr>
        <tr><th scope="row">250</th><td>3</td><td>2 for a fresh import</td></tr>
      </tbody>
    </table>
  </div>
  <p>Both methods returned the same game IDs for 249 mapped products and reported one absent ID in the 250-ID run. Pro saved one request (33%) with a ready snapshot, counting the link and file download. Each preparation poll adds one request. Once imported, repeat joins use zero API requests until you refresh the file.</p>
  <p>Mapping snapshots contain store and Game Data API identifiers only. They refresh on demand after 20 hours and can be served for up to 24 hours. The snapshot omits IDs still attached to merged catalog games. Batch lookup follows those merges and can resolve a product missing from the snapshot. Use batch lookup for those misses, changes newer than <code>as_of</code>, or additional mapping fields.</p>
  <p>Check <a href="/pricing">plan limits</a> and look for the Pro upgrade in your <a href="/dashboard">dashboard</a>. If the upgrade is unavailable there, <a href="/contact">contact us to change plans</a>.</p>`);
}
