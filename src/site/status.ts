import { json } from "../http";
import { cachedPriceHealth } from "../prices/overview";
import type { BaseContext } from "../routes";
import { readEndpointStatus, statusOperations } from "../status/metrics";
import { html, page, type SafeHtml } from "./html";

async function statusData({ env }: BaseContext) {
  const now = Date.now();
  const [snapshot, freshness] = await Promise.all([
    readEndpointStatus(env.DATA, now).catch(() => null),
    cachedPriceHealth(env, now).catch(() => null),
  ]);
  const endpoints = statusOperations(env).map((operation) => {
    const result = snapshot?.endpoints.find(({ method, path }) => method === operation.method && path === operation.path);
    return { ...operation, uptime_pct: result?.uptime_pct ?? null, p95_latency_ms: result?.p95_latency_ms ?? null };
  });
  const stores = freshness && Object.entries(freshness).map(([store, row]) => ({
    store,
    active: row.canary === null || row.canary.gate_opened_at !== null,
    last_success_at: row.last_success_at,
    canary: row.canary?.status ?? null,
    canary_checked_at: row.canary?.last_run_at ?? null,
  })).sort((a, b) => a.store.localeCompare(b.store));
  return {
    window_start: snapshot && new Date(snapshot.start).toISOString(),
    window_end: snapshot && new Date(snapshot.end).toISOString(),
    endpoints,
    stores,
  };
}

export async function statusJson(c: BaseContext): Promise<Response> {
  const data = await statusData(c);
  return json(data, data.stores === null && data.window_end === null ? 503 : 200);
}

function time(value: string | null, empty = "Awaiting first collect") {
  return value === null ? empty : html`<time datetime="${value}">${value.slice(0, 16).replace("T", " ")} UTC</time>`;
}

function statusTable(caption: string, columns: string[], rows: SafeHtml[]) {
  return html`<div class="status-table" role="region" aria-label="${caption}" tabindex="0">
    <table><caption>${caption}</caption><thead><tr>
      ${columns.map((column) => html`<th scope="col">${column}</th>`)}
    </tr></thead><tbody>${rows}</tbody></table>
  </div>`;
}

export async function statusPage(c: BaseContext): Promise<Response> {
  const { stores, endpoints, window_start, window_end } = await statusData(c);
  return page({ title: "Status · Game Data API", path: "/status", cache: "no-store",
    status: stores === null && window_end === null ? 503 : 200 }, html`
    <h1>Game Data API status</h1>
    <p><a href="/v1/status">Status JSON</a></p>
    <h2>API endpoints</h2>
    ${window_end
      ? html`<p>${time(window_start)} to ${time(window_end)}. Uptime is the share of observed requests that succeeded, excluding client errors and disconnects. P95 measures Worker wall time for successful requests.</p>
        ${statusTable("Endpoint uptime and latency", ["Endpoint", "Uptime", "P95 latency"], endpoints.map((endpoint) => html`
          <tr><th scope="row"><code>${endpoint.method} ${endpoint.path}</code></th>
          <td>${endpoint.uptime_pct === null ? "—" : `${endpoint.uptime_pct.toFixed(2)}%`}</td>
          <td>${endpoint.p95_latency_ms === null ? "—" : `${Math.round(endpoint.p95_latency_ms)} ms`}</td></tr>`))}`
      : html`<p>Endpoint measurements are currently unavailable.</p>`}
    <h2>Store prices</h2>
    <p>Each time shows the most recent successful price collect for the store. Stores awaiting launch are still in canary testing.</p>
    ${stores === null
      ? html`<p>Store freshness is currently unavailable.</p>`
      : statusTable("Store price freshness", ["Store", "Last successful collect", "Canary"], stores.map((row) => html`
        <tr><th scope="row">${row.store}${!row.active && html` <span class="muted">(awaiting launch)</span>`}</th>
        <td>${time(row.last_success_at)}</td><td>${row.canary ?? "—"}</td></tr>`))}
  `);
}
