import { IGDB_URL } from "../catalog/attribution";
import { openApiDocument } from "../openapi";
import { EXAMPLE_GAME, html, igdbGameLink, page, type SafeHtml } from "./html";

interface Parameter {
  name: string;
  in: string;
  required?: boolean;
  description?: string;
  schema?: { type?: string | string[]; enum?: unknown[]; pattern?: string; minimum?: number; maximum?: number };
}

interface Operation {
  summary?: string;
  description?: string;
  tags?: string[];
  security?: Record<string, unknown>[];
  parameters?: Parameter[];
  requestBody?: unknown;
  responses?: Record<string, { description?: string }>;
}

const METHODS = ["get", "post", "patch", "delete"] as const;
/** Public routes worth documenting for customers; the rest without an API key are internal. */
const PUBLIC_PATHS = new Set(["/v1/health", "/v1/plans", "/v1/openapi.json"]);
/**
 * API-key operations that need the internal `display` entitlement for every request, so no
 * public plan can call them. Kept in step with the route table by a test.
 */
export const INTERNAL_OPERATIONS = new Set(["GET /v1/games"]);

export interface DocOperation {
  method: string;
  path: string;
  operation: Operation;
  auth: "key" | "none";
}

/** Customer-facing operations from the OpenAPI document: API-key routes and a few public ones. */
export function customerOperations(document = openApiDocument()): DocOperation[] {
  const out: DocOperation[] = [];
  for (const [path, item] of Object.entries(document.paths as Record<string, Record<string, Operation>>)) {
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

function schemaText(schema: Parameter["schema"]): string {
  if (!schema) return "";
  if (schema.enum) return `one of ${schema.enum.join(", ")}`;
  const type = Array.isArray(schema.type) ? schema.type.join(" | ") : schema.type ?? "";
  const range = schema.minimum !== undefined || schema.maximum !== undefined ? ` ${schema.minimum ?? ""}–${schema.maximum ?? ""}` : "";
  return `${type}${range}${schema.pattern ? ` matching ${schema.pattern}` : ""}`;
}

/** Inline `code` from Markdown backticks, escaped. */
function inlineCode(text: string): SafeHtml {
  return html`${text.split("`").map((part, i) => (i % 2 ? html`<code>${part}</code>` : part))}`;
}

function anchorFor(op: DocOperation): string {
  return `${op.method}-${op.path}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function renderOperation(op: DocOperation): SafeHtml {
  const params = op.operation.parameters ?? [];
  const statuses = Object.entries(op.operation.responses ?? {});
  return html`<section class="endpoint" id="${anchorFor(op)}">
    <h3><span class="method">${op.method}</span> ${op.path}</h3>
    <p>${inlineCode(op.operation.summary ?? "")} ${op.auth === "key" ? html`<span class="badge">API key</span>` : html`<span class="badge">No auth</span>`}</p>
    ${params.length
      ? html`<table><thead><tr><th scope="col">Parameter</th><th scope="col">In</th><th scope="col">Type</th></tr></thead><tbody>${params.map(
          (param) => html`<tr><td><code>${param.name}</code>${param.required ? " (required)" : ""}${param.description ? html`<br><span class="muted">${inlineCode(param.description)}</span>` : ""}</td><td>${param.in}</td><td>${schemaText(param.schema)}</td></tr>`,
        )}</tbody></table>`
      : ""}
    ${statuses.length
      ? html`<p class="muted">Responses: ${statuses.map(([status, response], i) => html`${i ? "; " : ""}<code>${status}</code> ${inlineCode(response.description ?? "")}`)}</p>`
      : ""}
  </section>`;
}

/** Error codes a customer can get from any API-key route, and what to do about each. */
export const ERROR_CODES: readonly { status: number; code: string; fix: string }[] = [
  { status: 401, code: "missing_api_key", fix: "Send the key as `Authorization: Bearer <key>`." },
  { status: 401, code: "invalid_api_key", fix: "Check you copied the whole key. Production takes `gda_live_` keys, staging `gda_test_` keys." },
  { status: 401, code: "wrong_environment_key", fix: "A `gda_live_` key was sent to staging, or a `gda_test_` key to production." },
  { status: 401, code: "api_key_revoked", fix: "The key was revoked. Follow the `help` link: it says how to get a new key here." },
  { status: 401, code: "api_key_expired", fix: "The key was rotated and its grace period ended. Use the replacement key, or follow the `help` link." },
  { status: 403, code: "account_suspended", fix: "Contact us." },
  { status: 404, code: "not_tracked", fix: "We don't track prices for that product in that region yet." },
  { status: 429, code: "rate_limited", fix: "Over your key's per-minute limit. Wait `Retry-After` seconds, or move to a bigger plan." },
  { status: 429, code: "quota_exceeded", fix: "Your account's monthly quota is used up. Follow the `help` link (dashboard upgrade on Free, contact on a paid plan), or wait for the reset in `X-Quota-Reset`." },
];

function quickStart(origin: string): SafeHtml {
  const app = EXAMPLE_GAME.steamAppId;
  return html`<h2 id="quick-start">Quick start</h2>
  <ol>
    <li><a href="/signup">Get a free key</a> (no card). It starts with <code>gda_</code>. Keep it secret: send it only in the <code>Authorization</code> header, from your server.</li>
    <li>Save it in your shell: <code>export GDA_KEY=gda_...</code></li>
    <li>Make your first call with any of the examples below.</li>
  </ol>
  <p>The examples use Steam app ${app}. ${igdbGameLink(EXAMPLE_GAME.igdbUrl)}</p>
  <h3>curl</h3>
  <pre><code># Map a game across stores by its Steam app ID
curl -H "Authorization: Bearer $GDA_KEY" ${origin}/v1/games/external/steam/${app}

# Current Steam price in the US, and its price history
curl -H "Authorization: Bearer $GDA_KEY" "${origin}/v1/prices/steam/${app}?region=us"
curl -H "Authorization: Bearer $GDA_KEY" "${origin}/v1/prices/steam/${app}/history?region=us"

# Our Global popularity ranks
curl -H "Authorization: Bearer $GDA_KEY" "${origin}/v1/ranks?limit=10"

# Your quota and rate limit (free: does not spend quota)
curl -H "Authorization: Bearer $GDA_KEY" ${origin}/v1/usage</code></pre>
  <h3>JavaScript (Node 18+)</h3>
  <p>Save as <code>quickstart.mjs</code> and run <code>node quickstart.mjs</code>.</p>
  <pre><code>const res = await fetch("${origin}/v1/prices/steam/${app}?region=us", {
  headers: { Authorization: \`Bearer \${process.env.GDA_KEY}\` },
});
const body = await res.json();
if (!res.ok) throw new Error(\`\${body.error.code}: \${body.error.message}\`);
const [us] = body.prices;
// price is null when the game is free, unavailable in the region or not recently checked
if (us.price) console.log(us.price.finalMinor / 10 ** us.price.exponent, us.price.currency);
else console.log("no price:", us.status);</code></pre>
  <h3>Python 3 (standard library only)</h3>
  <p>Save as <code>quickstart.py</code> and run <code>python3 quickstart.py</code>.</p>
  <pre><code>import json, os, urllib.error, urllib.request

req = urllib.request.Request(
    "${origin}/v1/prices/steam/${app}?region=us",
    headers={"Authorization": f"Bearer {os.environ['GDA_KEY']}", "User-Agent": "my-app/1.0"},
)
try:
    with urllib.request.urlopen(req) as res:
        us = json.load(res)["prices"][0]
        price = us["price"]  # None when free, unavailable in the region or not recently checked
        if price:
            print(price["finalMinor"] / 10 ** price["exponent"], price["currency"])
        else:
            print("no price:", us["status"])
except urllib.error.HTTPError as err:
    error = json.load(err)["error"]
    print(err.code, error["code"], error["message"], error.get("help", ""))</code></pre>
  <p>Prices are integers in the currency's minor unit: divide <code>finalMinor</code> by 10 to the power of <code>exponent</code>.</p>
  <p>Send your own <code>User-Agent</code>, as the Python example does. Cloudflare, which hosts the API, refuses Python's default <code>Python-urllib</code> agent with <code>403</code> and <code>error code: 1010</code> before the request reaches us. <code>requests</code>, <code>httpx</code>, curl and <code>fetch</code> are fine as they are.</p>
  <h3 id="authentication">Authentication</h3>
  <p>Send <code>Authorization: Bearer &lt;key&gt;</code> on every request. Manage keys in the <a href="/dashboard">dashboard</a>, or with <code>/v1/keys</code>: create up to 10 per account, rotate with a grace period, revoke. Production keys start with <code>gda_live_</code>, staging keys with <code>gda_test_</code>; neither works on the other.</p>
  <h3 id="errors">Limits and errors</h3>
  <p>Every response includes an <code>X-Request-Id</code> header. Errors are JSON: <code>{"error": {"code", "message", "referenceId", "help"}}</code>. The <code>referenceId</code> matches the header. Quote either value when you contact us. <code>help</code> is a link to the fix when there is one, such as the upgrade page.</p>
  <p>Every request that spends quota returns <code>RateLimit-Limit</code>, <code>RateLimit-Remaining</code>, <code>RateLimit-Reset</code>, <code>X-Quota-Limit</code>, <code>X-Quota-Remaining</code> and <code>X-Quota-Reset</code>. Requests over a limit are refused, never billed, so the API never answers <code>402</code>.</p>
  <table><thead><tr><th scope="col">Status</th><th scope="col">Code</th><th scope="col">What to do</th></tr></thead><tbody>${ERROR_CODES.map(
    (entry) => html`<tr><td>${entry.status}</td><td><code>${entry.code}</code></td><td>${inlineCode(entry.fix)}</td></tr>`,
  )}</tbody></table>
  <h2 id="data">Data and attribution</h2>
  <h3>Game catalog</h3>
  <p>Public plans can look up cross-store ID mappings by catalog ID, slug, or store ID. Name search, direct IGDB ID lookups and <code>?view=display</code> require the internal display entitlement.</p>
  <h3>Game prices and deals</h3>
  <p><code>GET /v1/games/{id}/prices</code> returns every resellable store offer for a game with its checked time, lows and store link, and per region and currency the cheapest offer and lowest recorded price. <code>POST /v1/games/prices</code> looks up to 100 games in one region in one request. <code>GET /v1/deals</code> lists current discounts, filtered by store, region, currency, minimum discount or maximum price and paged with <code>cursor</code>. These responses carry no IGDB data beyond the credit.</p>
  <h3>Rank and popularity</h3>
  <p>Public plans receive our ranks, trend scores and official chart positions. IGDB popularity is available for internal display through <code>GET /v1/games/{id}/rank?view=display</code>.</p>
  <h3>Attribution</h3>
  <p>Name the store on every price you show and keep our store links as they are.</p>
  <p>Data from <a href="${IGDB_URL}">IGDB</a> is available for internal display only. Public plans receive IGDB IDs only as references within cross-store mappings.</p>
  <p>Credit cross-store references as “IDs: IGDB.com”. For internal display, use the returned IGDB <code>attribution</code>. Link the credit to <code>url</code> and include the game's page when <code>game_url</code> is present.</p>`;
}

export function docsPage(origin: string, document: ReturnType<typeof openApiDocument> = openApiDocument()): Response {
  const operations = customerOperations(document);
  const groups = new Map<string, DocOperation[]>();
  for (const op of operations) {
    const group = op.path.split("/")[2] ?? "other";
    groups.set(group, [...(groups.get(group) ?? []), op]);
  }
  return page(
    { title: "API documentation · Game Data API", description: "Endpoints, authentication and quick-start examples for the Game Data API.", path: "/docs" },
    html`<h1>API documentation</h1>
    <p class="lead">Version ${document.info.version}. REST over HTTPS, JSON responses. This page is generated from the <a href="/v1/openapi.json">OpenAPI 3.1 document</a>, which has every schema.</p>
    ${quickStart(origin)}
    <h2 id="reference">Reference</h2>
    <nav aria-label="Endpoints"><ul>${[...groups.keys()].map((group) => html`<li><a href="#group-${group}">${group}</a></li>`)}</ul></nav>
    ${[...groups.entries()].map(
      ([group, ops]) => html`<h2 id="group-${group}">${group}</h2>${ops.map(renderOperation)}`,
    )}`,
  );
}
