import { EXAMPLE_GAME } from "../public-api";
import { html, page } from "./html";

export function mcpDocsPage(origin: string): Response {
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
