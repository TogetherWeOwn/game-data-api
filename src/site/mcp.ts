import type { ListingSource } from "../signup-source";
import { EXAMPLE_GAME, PUBLIC_API_ORIGIN, STAGING_API_ORIGIN } from "../public-api";
import { html, page } from "./html";

const starter = `${PUBLIC_API_ORIGIN}/dashboard?plan=starter`;

export const firstOfferExample = `const key = process.env.GDA_KEY ?? "";
const origin = key.startsWith("gda_test_") ? "${STAGING_API_ORIGIN}"
  : key.startsWith("gda_live_") ? "${PUBLIC_API_ORIGIN}" : null;
const appId = process.argv[2] ?? "${EXAMPLE_GAME.steamAppId}";
const region = process.argv[3] ?? "us";

async function firstOffer() {
  if (!origin) throw new Error("Set GDA_KEY to your Game Data API test or live key.");
  const start = performance.now();
  const signal = AbortSignal.timeout(15_000);
  const headers = {
    Authorization: "Bearer " + key,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  let posts = 0;

  async function post(method, params, notification = false) {
    posts += 1;
    const message = { jsonrpc: "2.0", method, params };
    if (!notification) message.id = posts;
    const response = await fetch(origin + "/mcp", {
      method: "POST", headers, body: JSON.stringify(message), signal, redirect: "manual",
    });
    console.error("POST", posts, params?.name ? method + " " + params.name : method, response.status,
      "quota remaining:", response.headers.get("X-Quota-Remaining") ?? "unknown");
    if (response.status === 429) {
      const retryAfter = response.headers.get("Retry-After");
      throw new Error("Rate or quota limit reached. Retry-After: " + (retryAfter ?? "see account usage"));
    }
    if (notification && response.status === 202) return;
    if (response.status === 401) throw new Error("Check that GDA_KEY contains a valid key from your dashboard.");
    const reply = await response.json().catch(() => null);
    if (response.status === 403 && reply?.error?.code === "mcp_paid_plan_required") {
      throw new Error("Live MCP requires Starter, Pro or Business. Free live accounts can upgrade at ${starter}");
    }
    if (!response.ok || !reply?.result) throw new Error(method + " failed (HTTP " + response.status + ").");
    return reply.result;
  }

  async function tool(name, args) {
    const result = await post("tools/call", { name, arguments: args });
    if (result.isError && name === "game_mappings") {
      let code;
      try {
        code = JSON.parse(result.content?.[0]?.text ?? "null")?.code;
      } catch {
        // Plain-text tool errors use the generic message below.
      }
      if (code === "game_not_found") {
        throw new Error("No mapping for Steam app " + appId + ". Try another Steam app ID.");
      }
    }
    if (result.isError || !result.structuredContent) throw new Error(name + " did not return data.");
    return result.structuredContent;
  }

  const { protocolVersion } = await post("initialize", {
    protocolVersion: "2025-11-25", capabilities: {},
    clientInfo: { name: "gda-first-offer", version: "1.0.0" },
  });
  headers["MCP-Protocol-Version"] = protocolVersion;
  await post("notifications/initialized", undefined, true);
  const { tools } = await post("tools/list");
  if (!["game_mappings", "current_prices"].every((name) => tools.some((tool) => tool.name === name))) {
    throw new Error("This endpoint lacks the mapping or current-price tool.");
  }
  const { game_id } = await tool("game_mappings", { provider: "steam", product_id: appId });
  const { offers, igdb_url } = await tool("current_prices", { game_id, region });
  const offer = offers.find((item) => item.status === "priced" && Number.isInteger(item.price?.finalMinor));
  if (!offer) throw new Error("No priced offer for Steam app " + appId + " in " + region + ". Try another region or app ID.");
  console.log(JSON.stringify({
    game_id, region, store: offer.storeName, storeUrl: offer.storeUrl,
    finalMinor: offer.price.finalMinor, currency: offer.price.currency,
    discountPercent: offer.price.discountPercent,
    ...(igdb_url ? { "View on IGDB.com": igdb_url } : {}),
    posts, timeToFirstOfferMs: Math.round(performance.now() - start),
  }, null, 2));
}

try {
  await firstOffer();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}`;

export function mcpDocsPage(origin: string, listing: ListingSource | null = null): Response {
  const config = JSON.stringify({
    mcpServers: {
      "game-data-api": {
        type: "http",
        url: `${origin}/mcp`,
        headers: { Authorization: "Bearer <YOUR_GAME_DATA_API_KEY>" },
      },
    },
  }, null, 2);

  return page(
    { title: "MCP documentation · Game Data API", description: "Connect an MCP client to Game Data API.", path: "/docs/mcp" },
    html`<h1>Connect to Game Data API over MCP</h1>
    <p class="lead">Look up store prices, price history, deals, cross-store product IDs and Global ranks from your MCP client.</p>
    <h2>Connection</h2>
    <ol>
      <li>Use an API key from a <a href="/pricing">Starter, Pro or Business plan</a> for production. You can try MCP on staging with a Free test key.</li>
      <li>Add a remote MCP server with Streamable HTTP at <code>${origin}/mcp</code>.</li>
      <li>Set <code>Authorization: Bearer &lt;YOUR_GAME_DATA_API_KEY&gt;</code> in your client's server headers. Store the key in your client's secret store when available.</li>
    </ol>
    <p>Example configuration for clients that use an <code>mcpServers</code> object.</p>
    <pre><code>${config}</code></pre>
    <h2>Find your first regional offer</h2>
    <p><a href="${STAGING_API_ORIGIN}/signup">Create a Free test key on staging</a>. Open the sign-up link shown on the page in the same browser and copy the key shown after confirmation.</p>
    <p>Save the Node.js 24 example as <code>first-offer.mjs</code>. In Bash, set <code>GDA_KEY</code> with a hidden prompt, then run the example on your server.</p>
    <pre><code>read -rsp 'Game Data API key: ' GDA_KEY
printf '\\n'
export GDA_KEY
node first-offer.mjs</code></pre>
    <p>The example discovers the tools, maps Elden Ring (Steam app <code>${EXAMPLE_GAME.steamAppId}</code>) to a game UUID, then prints a current US offer in currency minor units. Pass a different Steam app ID and region as arguments, for example <code>node first-offer.mjs ${EXAMPLE_GAME.steamAppId} gb</code>.</p>
    <p>A successful run uses five metered POSTs. The script logs each response and remaining quota, then reports elapsed time from initialization to the first priced offer. It stops on a missing mapping, unavailable offers or HTTP <code>429</code>. For a limit, wait for the returned <code>Retry-After</code> interval before running it again.</p>
    <pre role="region" aria-label="Node.js first offer example" tabindex="0"><code>${firstOfferExample}</code></pre>
    <h3>Run on live with Starter</h3>
    <p>A test key runs on staging. For production, <a href="${PUBLIC_API_ORIGIN}/signup${listing ? `?source=${listing}` : ""}">create a live account</a> if you need one, then open the <a href="${starter}">Starter upgrade in the production dashboard</a>, load your live key and choose Starter. If Checkout is unavailable, <a href="${PUBLIC_API_ORIGIN}/contact">contact support to upgrade</a>.</p>
    <p>When the dashboard shows Starter, set <code>GDA_KEY</code> to the same live key and rerun the example. Live Free keys receive <code>403 mcp_paid_plan_required</code>.</p>
    <h2>Tools</h2>
    <dl>
      <dt><code>game_mappings</code></dt>
      <dd>Use a store provider and product ID, such as <code>steam</code> and <code>${EXAMPLE_GAME.steamAppId}</code>, to find the Game Data API game UUID and cross-store IDs.</dd>
      <dt><code>current_prices</code></dt>
      <dd>Get current offers and price lows using the game UUID and a region such as <code>us</code>.</dd>
      <dt><code>price_history</code></dt>
      <dd>Look up observed price changes by store, product ID and region. Pass <code>next</code> as <code>before</code> to continue.</dd>
      <dt><code>global_ranks</code></dt>
      <dd>Page through our Global popularity chart with <code>limit</code> and <code>offset</code>. Results include 24-hour and 7-day rank and score changes when available.</dd>
      <dt><code>global_trends</code></dt>
      <dd>Find games gaining popularity over <code>24h</code> or <code>7d</code>.</dd>
      <dt><code>search_deals</code></dt>
      <dd>Filter discounts by region, store, currency or price. Pass <code>next</code> as <code>cursor</code> with the same filters to continue, even if a page is empty.</dd>
    </dl>
    <p>Credit cross-store references as “IDs: IGDB.com”. When a game has <code>igdb_url</code>, show it as “View on IGDB.com”.</p>
    <h2>Usage and limits</h2>
    <p>Each admitted MCP POST uses one request from the same per-key minute limit and account monthly quota as REST. This includes initialization, notifications and tool discovery. The transport returns JSON responses for individual messages and uses no persistent session.</p>
    <p>Check <a href="/docs#group-usage">account usage</a> with <code>GET /v1/usage</code>. An exhausted limit returns HTTP <code>429</code> with <code>Retry-After</code>.</p>`,
  );
}
