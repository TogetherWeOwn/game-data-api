import type { ListingSource } from "../signup-source";
import { API_ERRORS, HISTORICAL_LOWS_UPGRADE_ANCHOR } from "../api-errors";
import { IGDB_URL } from "../catalog/attribution";
import { openApiDocument } from "../openapi";
import type { OpenApiOperation } from "../openapi-examples";
import { PLANS } from "../plans";
import { EXAMPLE_GAME } from "../public-api";
import { freshnessSection } from "./freshness";
import { html, igdbGameLink, page, type SafeHtml } from "./html";
import { POSTMAN_QUICKSTART_PATH } from "./postman";
import { STEAM_WATCHLIST_PATH } from "./steam-watchlist";
import { PRICE_ALERT_INBOX_SCHEMA, PRICE_ALERT_RECEIVER_PATH } from "./price-alert-example";
import { PRICE_EXPORT_SAMPLE_PATH } from "./price-export-sample";
import { EXAMPLE_USER_AGENT, requestExamples } from "./request-examples";
import type { sdkRelease } from "./sdk";
import { sdkQuickstart } from "./sdk-quickstart";
import { WINTER_SALE_PATH } from "./winter-sale";

interface ParameterSchema {
  type?: string | string[];
  enum?: unknown[];
  pattern?: string;
  minimum?: number;
  maximum?: number;
}

const METHODS = ["get", "post", "patch", "delete"] as const;
const PUBLIC_PATHS = new Set(["/v1/health", "/v1/plans", "/v1/openapi.json", "/v1/status"]);
export const INTERNAL_OPERATIONS = new Set([
  "GET /v1/games",
  "GET /v1/games/{id}/subscriptions",
  "GET /v1/subscriptions/{service}/games",
]);

export interface DocOperation {
  method: string;
  path: string;
  operation: OpenApiOperation;
  auth: "key" | "none";
}

export function customerOperations(document = openApiDocument()): DocOperation[] {
  const out: DocOperation[] = [];
  for (const [path, item] of Object.entries(
    document.paths as Record<string, Record<string, OpenApiOperation>>,
  )) {
    for (const method of METHODS) {
      const operation = item[method];
      if (!operation) continue;
      const usesKey = operation.security?.some((scheme) => "apiKey" in scheme) === true;
      if (!usesKey && !PUBLIC_PATHS.has(path)) continue;
      if (INTERNAL_OPERATIONS.has(`${method.toUpperCase()} ${path}`)) continue;
      out.push({ method: method.toUpperCase(), path, operation, auth: usesKey ? "key" : "none" });
    }
  }
  return out;
}

function schemaText(schema?: ParameterSchema): string {
  if (!schema) return "";
  if (schema.enum) return `one of ${schema.enum.join(", ")}`;
  const type = Array.isArray(schema.type) ? schema.type.join(" | ") : (schema.type ?? "");
  const range =
    schema.minimum !== undefined || schema.maximum !== undefined
      ? ` ${schema.minimum ?? ""}–${schema.maximum ?? ""}`
      : "";
  return `${type}${range}${schema.pattern ? ` matching ${schema.pattern}` : ""}`;
}

function inlineCode(text: string): SafeHtml {
  return html`${text.split("`").map((part, i) => (i % 2 ? html`<code>${part}</code>` : part))}`;
}

function anchorFor(op: DocOperation): string {
  return `${op.method}-${op.path}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function codeBlock(label: string, value: string): SafeHtml {
  return html`<pre role="region" aria-label="${label}" tabindex="0"><code>${value}</code></pre>`;
}

function requestDisclosure(open: boolean, content: SafeHtml): SafeHtml {
  return open ? html`<details open>${content}</details>` : html`<details>${content}</details>`;
}

function exampleGameUrls(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(exampleGameUrls);
  if (typeof value !== "object" || value === null) return [];
  const { igdb_url, ...fields } = value as Record<string, unknown>;
  return [
    ...(typeof igdb_url === "string" ? [igdb_url] : []),
    ...Object.values(fields).flatMap(exampleGameUrls),
  ];
}

function renderOperation(
  op: DocOperation,
  origin: string,
  first: boolean,
  sdkAvailable: boolean,
): SafeHtml {
  const params = op.operation.parameters ?? [];
  const statuses = Object.entries(op.operation.responses ?? {});
  const examples = requestExamples(op, origin);
  const success = statuses.find(([status]) => status.startsWith("2"));
  const media = success?.[1].content;
  return html`<section class="endpoint" id="${anchorFor(op)}">
    <h3><span class="method">${op.method}</span> ${op.path}</h3>
    <p>${inlineCode(op.operation.summary ?? "")} ${op.auth === "key" ? html`<span class="badge">API key</span>` : html`<span class="badge">No auth</span>`}</p>
    ${
      params.length
        ? html`<table><thead><tr><th scope="col">Parameter</th><th scope="col">In</th><th scope="col">Type</th></tr></thead><tbody>${params.map(
            (param) =>
              html`<tr><td><code>${param.name}</code>${param.required ? " (required)" : ""}${param.description ? html`<br><span class="muted">${inlineCode(param.description)}</span>` : ""}</td><td>${param.in}</td><td>${schemaText(param.schema)}</td></tr>`,
          )}</tbody></table>`
        : ""
    }
    ${op.operation.description ? html`<p>${inlineCode(op.operation.description)}</p>` : ""}
    ${sdkAvailable && op.operation.operationId === "listDeals" ? html`<p><a href="#typescript-deals">TypeScript SDK deals pagination example</a></p>` : ""}
    ${
      statuses.length
        ? html`<p class="muted">Responses: ${statuses.map(([status, response], i) => html`${i ? "; " : ""}<code>${status}</code> ${inlineCode(response.description ?? "")}`)}</p>`
        : ""
    }
    ${requestDisclosure(
      first,
      html`<summary>Request examples</summary>
      ${examples.env === "GDA_GAME_ID" ? html`<p>Set <code>GDA_GAME_ID</code> to the <code>data.id</code> from the <a href="#get-v1-games-external-provider-externalid">external-ID lookup</a>.</p>` : ""}
      ${examples.env === "GDA_TARGET_KEY_ID" ? html`<p>Use a spare key when trying this request. Set <code>GDA_TARGET_KEY_ID</code> to its <code>id</code> from <a href="#get-v1-keys">the key list</a>.</p>` : ""}
      ${examples.env === "GDA_EXPORT_URL" ? html`<p>Set <code>GDA_EXPORT_URL</code> to the full <code>download_url</code> from <a href="#get-v1-exports-dataset">the link request</a>. Use the same key for both calls.</p>` : ""}
      <h4>curl</h4>${codeBlock("curl request", examples.curl)}
      <h4>TypeScript (fetch)</h4>${codeBlock("TypeScript fetch request", examples.typescript)}
      <h4>Python (requests)</h4>${codeBlock("Python requests example", examples.python)}
      <h4>Python (standard library)</h4>${codeBlock("Python standard library example", examples.pythonStdlib)}
    `,
    )}
    ${Object.entries(Object.values(media ?? {})[0]?.examples ?? {}).map(([name, { value }]) => {
      const label = `${success?.[0]} response example${name === "default" ? "" : ` (${name})`}`;
      const links = [...new Set(exampleGameUrls(value))];
      return html`<details><summary>${label}</summary>${codeBlock(label, typeof value === "string" ? value : JSON.stringify(value, null, 2))}
        ${links.map((url) => html`<p>${igdbGameLink(url)}</p>`)}
      </details>`;
    })}
  </section>`;
}

function quickStart(listing: ListingSource | null): SafeHtml {
  return html`<h2 id="quick-start">Quick start</h2>
  <ol>
    <li><a href="/signup${listing ? `?source=${listing}` : ""}">Get a free key</a> without a card. Keep it secret and make authenticated calls from your server.</li>
    <li>Set <code>GDA_KEY</code> in your shell with <code>export GDA_KEY='your key'</code>.</li>
    <li><a href="#get-v1-games-external-provider-externalid">Look up Steam app ${EXAMPLE_GAME.steamAppId}</a>, then reuse its <code>data.id</code> to fetch <a href="#get-v1-games-id-prices">cross-store prices</a>. ${igdbGameLink(EXAMPLE_GAME.igdbUrl)}</li>
  </ol>
  <p><a href="/docs/coverage">Check catalog and price coverage for your own products</a> on the Free plan.</p>
  <p><a href="${WINTER_SALE_PATH}">Steam Winter Sale developer guide</a> with a one-request Free price check and the Starter sale-lows workflow.</p>
  <p><a href="${POSTMAN_QUICKSTART_PATH}" download>Download the Steam Sale Postman collection</a>. Import it in Postman and set <code>apiKey</code> locally to try the Free current price or Starter sale lows.</p>
  <p><a href="${STEAM_WATCHLIST_PATH}" download>Download the Node.js Steam watchlist</a> or <a href="${WINTER_SALE_PATH}#sale-watchlist">see how to check up to 100 Steam apps in the US and Great Britain on Free</a>.</p>
  <p>On a paid plan, <a href="/docs/coverage#sale-lows">compare Steam lows in the US and Great Britain</a> before and during the Winter Sale.</p>
  <p>Every endpoint below has examples for curl, TypeScript (save as <code>quickstart.mts</code> and run <code>node quickstart.mts</code> on Node.js 24+), and Python (install <code>requests</code> with <code>python -m pip install requests</code>, or use the standard-library <code>urllib</code> example with no install).</p>
  <p>Send a descriptive <code>User-Agent</code> header such as <code>${EXAMPLE_USER_AGENT}</code>. <a href="#troubleshooting-1010">Python's default <code>urllib</code> User-Agent is refused with 403 error 1010</a>.</p>
  <p>Prices use currency minor units. Divide <code>finalMinor</code> by 10 to the power of <code>exponent</code>.</p>
  <h3 id="authentication">Authentication</h3>
  <p>Send <code>Authorization: Bearer &lt;key&gt;</code> on endpoints marked API key. Manage keys in the <a href="/dashboard">dashboard</a>, or with <code>/v1/keys</code>: create up to 10 per account, rotate with a grace period, revoke. Production keys start with <code>gda_live_</code>, staging keys with <code>gda_test_</code>; neither works on the other.</p>
`;
}

function errorsAndData(publicStatus: boolean): SafeHtml {
  return html`<h2 id="errors">Limits and errors</h2>
  <p>Every response includes an <code>X-Request-Id</code> header. API errors contain an <code>error</code> object with a stable <code>code</code>, an actionable <code>message</code>, a matching <code>referenceId</code>, and a <code>help</code> link. Use <code>code</code> for branching and show <code>message</code> to people. Quote the request ID when you contact us.</p>
  <p>Every request that spends quota returns <code>RateLimit-Limit</code>, <code>RateLimit-Remaining</code>, <code>RateLimit-Reset</code>, <code>X-Quota-Limit</code>, <code>X-Quota-Remaining</code> and <code>X-Quota-Reset</code>. Requests over a limit are refused, never billed, so the API never answers <code>402</code>.</p>
  <p><code>GET /v1/usage</code> reports <code>quota.used</code> as requests spent this month; it only grows until the monthly reset. Requests held in leases that may still be returned appear in <code>quota.reserved</code> and count against the cap until the lease settles. That takes seconds for a lease that is handed back and a few minutes for one that is used up completely, counted from the account's next data request that needs a new lease. <code>quota.remaining</code> is the limit minus <code>used</code> and <code>reserved</code>.</p>
  <p>Account, usage, key management and checkout requests are free and available at zero data quota. They share a limit of 120 requests per minute across all keys on the account.</p>
  <p>Free and Starter accounts get <code>X-Quota-Upgrade</code> on metered responses when their monthly quota reaches 80% or the cap. The header includes a pricing URL, the next plan and the threshold. Thresholds use the gateway’s quota view, which can include units reserved by other Workers. On <code>429 quota_exceeded</code>, <code>error.message</code> names that plan and <code>error.help</code> gives its pricing URL. View the same guidance in the dashboard or in <code>GET /v1/usage</code>.</p>
  <table><thead><tr><th scope="col">Status</th><th scope="col">Code</th><th scope="col">What to do</th></tr></thead><tbody>${Object.entries(
    API_ERRORS,
  ).map(
    ([code, [status, fix]]) =>
      html`<tr id="error-${code}"><td>${status}</td><td><code>${code}</code></td><td>${inlineCode(fix)}</td></tr>`,
  )}</tbody></table>
  <h3 id="troubleshooting-1010">403 with <code>error code: 1010</code></h3>
  <p>A plain-text <code>403</code> body of <code>error code: 1010</code> comes from Cloudflare before the request reaches the API, so it has no <code>X-Request-Id</code> and spends no quota. Cloudflare refuses some default client signatures, including Python's <code>urllib</code> (<code>Python-urllib/3.x</code>). Set your own <code>User-Agent</code> header, for example <code>User-Agent: ${EXAMPLE_USER_AGENT}</code>, as in the Python standard library examples. curl, Node.js <code>fetch</code> and Python <code>requests</code> work with their defaults.</p>
  <h2 id="data">Data and attribution</h2>
  <h3>Game catalog</h3>
  <p>Public plans can look up cross-store ID mappings by catalog ID, slug, or store ID. Name search, direct IGDB ID lookups and <code>?view=display</code> require the internal display entitlement.</p>
  <h3 id="store-availability">Store availability</h3>
  <p>Not every store listed is live yet. See <a href="/docs/coverage#store-launch">which stores are live</a>${publicStatus && html` or <a href="/status">service status</a>`} for the current list.</p>
  <p>Every keyed plan can <a href="#get-v1-games-id-platforms">discover store-observed platforms</a>. Starter, Pro and Business can <a href="#get-v1-games-id-availability">look up release states and dates</a> by storefront, market and platform. Each result links to its official source.</p>
  <h3 id="system-requirements">Publisher system requirements</h3>
  <p>Starter, Pro and Business can <a href="#get-v1-games-external-steam-appid-system-requirements">look up one game's system requirements by Steam app ID</a>. Coverage includes the 20 pilot games and eight Windows releases in the first expansion. Each available fact includes the publisher, the source URL and the UTC time we checked it. Keep this credit with the fact when you display it.</p>
  <p>OS, CPU and GPU lists include verified publisher-stated alternatives within a profile. The edition, when present, applies to the whole profile. Omitted fields indicate unavailable facts. An empty <code>profiles</code> list means the catalog covers the game and has no verified facts available. Games outside the catalog return <code>404</code>. Follow the source link for details on the publisher’s tier and performance targets. Response examples use fictional facts.</p>
  <h3>Game prices and deals</h3>
  <p><code>GET /v1/games/{id}/prices</code> returns every resellable store offer for a game with its checked time, lows and store link, and per region and currency the cheapest offer and lowest recorded price. <code>POST /v1/games/prices</code> looks up to 100 games in one region in one request. <code>GET /v1/deals</code> lists current discounts, filtered by store, region, currency, minimum discount or maximum price and paged with <code>cursor</code>. These responses carry no IGDB data beyond the credit.</p>
  <h3 id="price-history">Price history and historical lows</h3>
  <p>Free includes ${PLANS.free.priceHistoryDays} days of recorded public store price changes, Starter ${PLANS.starter.priceHistoryDays} days, Pro ${PLANS.pro.priceHistoryDays} days, and Business all recorded public changes. The same history depth applies in MCP. Pass <code>next</code> back as <code>before</code> until it is <code>null</code>. A tracked product can return an empty page if there are no recorded changes in that window. <code>points</code> lists readings that hold only at their own time: a reading that arrived after a newer one and cannot be ordered against it, or both readings of one instant that disagree (<code>conflict: true</code>; the other side is the change or point at the same time). A point is never the current price and never starts a period. <a href="#get-v1-prices-store-productid-history">Price history endpoint and examples</a></p>
  <p>Current-price responses include low-price summaries on every plan. Starter, Pro and Business can also call the dedicated lows endpoints for all-time, rolling 90-day and named sale-event lows by currency. These summaries can cover observations older than your plan's change history window. “All recorded” starts with the eligible observations we have for the product, market and currency. Collection can start after release and can have gaps. Each low credits the store and links to the product. <a href="#get-v1-prices-store-productid-lows">Store product lows</a> · <a href="#get-v1-games-id-prices-lows">Cross-store game lows</a></p>
  <p>Current prices, public history, lows and alerts use directly collected storefront prices. Affiliate-feed and keyed Steam Web API prices are excluded, whenever they arrive.</p>
  <p>Sale lows use the most recent started event for each store by default. To choose a started event, send its ID as <code>event</code>, for example <code>steam-winter-2026</code> from December 17, 2026 at 18:00 UTC. A price carries into the start of a window if we last saw it in effect there and its known sale end has yet to pass. An unavailable or restricted observation ends that carryover.</p>
  <h4 id="${HISTORICAL_LOWS_UPGRADE_ANCHOR}">Unlock historical lows on Starter</h4>
  <p>On Free, open the <a href="/dashboard?plan=starter">Starter upgrade in the dashboard</a>, load your existing API key and choose Starter. If Checkout is unavailable, <a href="/contact">contact support to upgrade</a>. When the dashboard shows Starter, retry the same request with your existing API key.</p>
  <h3 id="price-alerts">Price-drop webhooks</h3>
  <ol>
    <li>On Starter, Pro or Business, send <code>POST /v1/price-alerts</code> with your public HTTPS <code>endpoint</code>, <code>region</code>, <code>currency</code>, and a <code>gameId</code>, <code>store</code>, or both. Choose a minimum percentage drop from the previous observed price (<code>dropPercent</code>) or a crossing from above to at or below your target (<code>targetMinor</code>, in currency minor units).</li>
    <li>Save the returned <code>signingSecret</code>. At your receiver's HTTPS origin, serve <code>GET /.well-known/gda-price-alerts/{id}</code> with a 2xx response and the returned <code>challenge</code> in the <code>X-GDA-Webhook-Challenge</code> response header. Call <code>POST /v1/price-alerts/{id}/verify</code> to activate the rule.</li>
    <li>For each <code>price.drop</code> POST, verify <code>X-GDA-Signature</code> as <code>v1=</code> followed by the hex HMAC-SHA256 of <code>X-GDA-Timestamp</code>, a dot, and the raw body bytes. Use the signing secret as UTF-8 bytes and compare signatures in constant time. Reject stale timestamps and deduplicate by the signed body's <code>id</code> before returning 2xx.</li>
  </ol>
  <p>Get the last 30 days of delivery statuses and attempt counts from <code>GET /v1/price-alerts/deliveries</code>. An unsuccessful delivery gets up to three retries. Each keeps the same event ID and body. Daily event caps reset at midnight UTC. Rule management and delivery logs belong to the key that registered the rule, and move to its replacement when you rotate it. See <a href="/pricing">plan limits</a>.</p>
  <p><a href="#price-alert-receiver">Run the price-drop webhook receiver example</a> on Cloudflare Workers.</p>
  ${priceAlertQuickstart()}
  <h3>Rank and popularity</h3>
  <p>Public plans receive our ranks, trend scores and official chart positions. IGDB popularity is available for internal display through <code>GET /v1/games/{id}/rank?view=display</code>.</p>
  <h3 id="bulk-exports">Bulk exports on Pro and Business</h3>
  <p>Request a link from <a href="#get-v1-exports-dataset"><code>GET /v1/exports/{dataset}</code></a>. If you get <code>202</code>, poll after <code>Retry-After</code> seconds. Download the file within 15 minutes using the same API key. Link requests, polls and downloads each count once against your request limits.</p>
  <ul>
    <li><code>prices</code> gives observed Steam storefront price drops from the last seven days. Each row gives the store name, product URL, region, observation time, previous and latest amounts, and the difference in currency minor units. Use per-game prices to check current offers.</li>
    <li><code>ranks</code> gives our Global top chart with 24-hour and 7-day rank and score changes where available. <code>as_of</code> is the ranking snapshot time.</li>
    <li><code>mappings</code> gives store product IDs joined by our <code>game_id</code>. See the <a href="/docs/coverage#mapping-import">local import example and Starter request comparison</a>.</li>
  </ul>
  <p>Files contain one JSON object per line. Price and mapping exports refresh on demand after 20 hours and can be served for up to 24 hours. While a confirmed Steam sale is open, the price export is never a file taken before the sale started: you get <code>202</code> until a new one is ready. In the first 30 minutes of the sale it refreshes on demand after 10 minutes, then after 1 hour until 12 hours in, then after 4 hours until 48 hours in; the older file is still served while the new one builds. Rank exports check for a new snapshot hourly. Credit “Game data: Together We Own” and keep each store name and link when displaying prices.</p>
  <h4 id="steam-price-export">Steam price export recipe</h4>
  <p>Run a daily server job to find Steam price drops for a watchlist. The export covers observed drops among tracked, mapped Steam storefront products and regions. It includes a row when the latest price change falls within seven days of <code>as_of</code> and the preceding direct-store price was higher in the same currency. A missing row gives you no current-price information. Use the <a href="#get-v1-prices-store-productid">current-price endpoint</a> to verify an offer before displaying it as current.</p>
  <ol>
    <li><a href="${PRICE_EXPORT_SAMPLE_PATH}" download>Download the Node.js price export sample</a>. Run it on a server with Node.js 24 and set <code>GDA_KEY</code> in its environment. A Starter key gets <code>403 entitlement_required</code> and the sample prints the upgrade path. <a href="/contact">Contact us</a> to move an existing subscription to Pro. See <a href="/pricing">Pricing</a> for plan limits.</li>
    <li>Run <code>node price-export.mjs</code>. The sample defaults to production. Set <code>GDA_ORIGIN</code> to your test API origin if you use a test key. The sample uses the same key for both requests, refuses redirects, checks the download's origin, and leaves the signed URL out of output. Keep the key and signed URL on the server.</li>
    <li>Filter <code>steam-price-drops.ndjson</code> by your watchlist's <code>store_product_id</code>, <code>region</code> and <code>currency</code>. Preserve the store name, unchanged store URL and “Game data: Together We Own” credit when showing exported prices. Amounts are in currency minor units, with <code>exponent</code> giving the number of decimal places.</li>
  </ol>
  <p>The sample streams and validates UTF-8, JSON, row fields and the advertised byte and row counts. It replaces the output file only after validation succeeds. An empty export is valid. Compare <code>as_of</code> across runs to detect a reused snapshot. Outside a Steam sale the API can serve a file up to 24 hours old and starts refreshing it on demand after 20 hours. During a confirmed sale it refreshes after 10 minutes (first 30 minutes), 1 hour (to 12 hours) or 4 hours (to 48 hours), and a file whose <code>as_of</code> is before the sale started is not served. <code>observed_at</code> is the individual price change time.</p>
  <p>On <code>202</code>, the sample waits for <code>Retry-After</code> when it is between 1 and 60 seconds. A link lasts 15 minutes. If a download reports <code>invalid_export_signature</code>, the sample asks for one fresh link. The limit is six link requests total, with 15 seconds per link request and two minutes per download. After a failure, leave the last validated file in place and retry on your next scheduled run.</p>
  <p>In an isolated 12-product, one-region fixture, a ready export took <strong>2 requests</strong> and delivered 3 rows, including 2 watchlist drops. The same check using one history request for each product took <strong>12 requests</strong> and delivered 24 price observations, yielding the same 2 drops. With one <code>202</code>, the export took 3 requests. Counts depend on preparation polls and the watchlist. If you already store prior prices and only need current amounts, you can batch up to 100 product IDs in one <a href="#get-v1-prices-store">current-price request</a>.</p>
  <h3>Attribution</h3>
  <p>Name the store on every price you show and keep our store links as they are.</p>
  <p>Data from <a href="${IGDB_URL}">IGDB</a> is available for internal display only. Public plans receive IGDB IDs only as references within cross-store mappings.</p>
  <p>Credit cross-store references as “IDs: IGDB.com”. When a game has <code>igdb_url</code>, use it for the “View on IGDB.com” link. For internal display, also show the returned <code>attribution</code> with a link to its <code>url</code>.</p>`;
}

function priceAlertQuickstart(): SafeHtml {
  return html`<h4 id="price-alert-receiver">Price-drop receiver quickstart</h4>
  <p>Use a Starter, Pro or Business API key, a Cloudflare account with Wrangler signed in, and <code>curl</code> and <code>jq</code>. Set <code>GDA_URL</code> to the API origin and <code>GDA_KEY</code> to the matching key. In an empty directory, save the <a href="${PRICE_ALERT_RECEIVER_PATH}">receiver Worker module</a> as <code>price-drop-receiver.mjs</code>.</p>
  <ol>
    <li>Create the inbox database with <code>npx wrangler d1 create price-drop-inbox</code>. Save this as <code>wrangler.jsonc</code> and replace the database ID with the one Wrangler prints.
    ${codeBlock(
      "Receiver configuration",
      `{
  "name": "price-drop-receiver",
  "main": "price-drop-receiver.mjs",
  "compatibility_date": "2026-11-29",
  "workers_dev": true,
  "preview_urls": false,
  "d1_databases": [{
    "binding": "DB",
    "database_name": "price-drop-inbox",
    "database_id": "YOUR_DATABASE_ID"
  }]
}`,
    )}
    <p>Save the SQL as <code>inbox.sql</code>. Apply it with <code>npx wrangler d1 execute DB --remote --file inbox.sql</code> and deploy with <code>npx wrangler deploy</code>.</p>
    ${codeBlock("Inbox schema", PRICE_ALERT_INBOX_SCHEMA)}</li>
    <li>Set <code>RECEIVER_URL</code> to the HTTPS origin Wrangler prints, without a trailing slash. Register a rule for Steam US price drops of at least 20% and load its credentials as Worker secrets. This example serves one rule per receiver. Add a <code>gameId</code> to watch one game and conserve your daily event allowance.
    ${codeBlock(
      "Register and configure one rule in Bash",
      String.raw`ALERT_ID=$(
  set -euo pipefail
  registration=$(mktemp)
  trap 'rm -f -- "$registration"' EXIT
  printf 'Authorization: Bearer %s\n' "$GDA_KEY" |
    curl --fail-with-body --silent --show-error -H @- -H 'Content-Type: application/json' \
      --data "$(jq -n --arg endpoint "$RECEIVER_URL/price-drop" \
        '{endpoint: $endpoint, store: "steam", region: "us", currency: "USD", dropPercent: 20}')" \
      "$GDA_URL/v1/price-alerts" > "$registration"
  jq -e '{GDA_ALERT_ID: .data.id, GDA_CHALLENGE: .challenge, GDA_SIGNING_SECRET: .signingSecret}
    | select(all(.[]; type == "string" and length > 0))' "$registration" |
    npx wrangler secret bulk >&2
  jq -er '.data.id' "$registration"
)`,
    )}</li>
    <li>Activate the rule, then check the delivery log after a qualifying price is observed.
    ${codeBlock(
      "Verify ownership and check deliveries",
      String.raw`printf 'Authorization: Bearer %s\n' "$GDA_KEY" |
  curl --fail-with-body --silent --show-error -H @- -X POST "$GDA_URL/v1/price-alerts/$ALERT_ID/verify"
printf 'Authorization: Bearer %s\n' "$GDA_KEY" |
  curl --fail-with-body --silent --show-error -H @- "$GDA_URL/v1/price-alerts/deliveries"`,
    )}</li>
  </ol>
  <p>The receiver verifies the raw bytes within a five-minute timestamp window and returns <code>204</code> after the event is stored. A retry or concurrent delivery with the same signed ID leaves one inbox row. Inspect the inbox with <code>npx wrangler d1 execute DB --remote --command 'SELECT event_id, received_at FROM price_drop_inbox'</code>. If you add downstream actions, use the same event ID as their idempotency key and keep inbox IDs at least through the API's 24-hour delivery window.</p>
  <p>If delivery fails, check <code>attempts</code>, <code>lastHttpStatus</code> and <code>lastError</code> in the delivery log. When <a href="/contact">contacting support</a>, include the event ID and latest attempt status. Keep API keys and signing secrets private.</p>
  <p>To stop the example, use the registration key to call <code>DELETE /v1/price-alerts/$ALERT_ID</code>, then delete the example Worker and its D1 database.</p>`;
}

function typescriptClient(
  origin: string,
  sdk: NonNullable<ReturnType<typeof sdkRelease>>,
): SafeHtml {
  const tarball = `${sdk.path}/${sdk.filename}`;
  return html`<h2 id="typescript-client">TypeScript client</h2>
    <p><a href="${tarball}">Download the TypeScript client ${sdk.version} (.tgz)</a> ·
      <a href="${sdk.path}/openapi.json">Matching OpenAPI snapshot</a> ·
      <a href="${sdk.path}/SHA256SUMS">SHA-256 checksums</a></p>
    <p>In a Node.js 24 project, install the package from its release URL.</p>
    ${codeBlock("Install the TypeScript client", `npm install ${origin}${tarball}`)}
    <p>Set <code>GDA_KEY</code> as above. Save this example as <code>lookup.mts</code> and run <code>node lookup.mts</code>. For staging, set <code>GDA_URL</code> to the staging origin and use a test key.</p>
    ${codeBlock("Look up a Steam game with the TypeScript client", sdkQuickstart(EXAMPLE_GAME.steamAppId))}
    <h3 id="typescript-deals">Page through current deals</h3>
    <p>After installing the client above, set <code>GDA_KEY</code>, copy the bundled example into your project, and run it on Node.js 24.</p>
    ${codeBlock("Run the bundled deals example", "cp node_modules/@togetherweown/game-data-client/examples/deals.mts ./deals.mts\nnode deals.mts")}
    <p>The example walks Steam's US deals in USD with discounts of 50% or more. It keeps the filters fixed and follows <code>next</code> as <code>cursor</code> even after empty pages, until <code>next</code> is <code>null</code>. It prints the request count and request IDs. Press Ctrl+C to cancel. On an API error, it stops and reports when to try again if the response includes <code>Retry-After</code>.</p>`;
}

export function docsPage(
  origin: string,
  document: ReturnType<typeof openApiDocument> = openApiDocument(),
  sdk?: ReturnType<typeof sdkRelease>,
  listing: ListingSource | null = null,
): Response {
  const operations = customerOperations(document);
  const groups = new Map<string, DocOperation[]>();
  for (const op of operations) {
    const group = op.path.split("/")[2] ?? "other";
    groups.set(group, [...(groups.get(group) ?? []), op]);
  }
  return page(
    {
      title: "API documentation · Game Data API",
      description: "Endpoints, authentication and quick-start examples for the Game Data API.",
      path: "/docs",
    },
    html`<h1>API documentation</h1>
    <p class="lead">Version ${document.info.version}. REST over HTTPS with JSON responses and NDJSON file downloads. This page uses the <a href="/v1/openapi.json">OpenAPI 3.1 document</a>.</p>
    <p><a href="/docs/mcp">Connect an MCP client</a></p>
    ${"/v1/status" in document.paths && html`<p><a href="/status">Service status</a></p>`}
    ${quickStart(listing)}
    ${sdk && typescriptClient(origin, sdk)}
    <h2 id="reference">Reference</h2>
    <nav aria-label="Endpoints"><ul>${[...groups.keys()].map((group) => html`<li><a href="#group-${group}">${group}</a></li>`)}</ul></nav>
    ${[...groups.entries()].map(
      ([group, ops]) =>
        html`<h2 id="group-${group}">${group}</h2>${ops.map((op) => renderOperation(op, origin, op.operation.operationId === "getGameByExternalId", sdk !== undefined))}`,
    )}
    ${freshnessSection("/v1/status" in document.paths)}
    ${errorsAndData("/v1/status" in document.paths)}`,
  );
}
