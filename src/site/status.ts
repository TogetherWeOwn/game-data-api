import { json } from "../http";
import { cachedPriceHealth } from "../prices/overview";
import type { BaseContext } from "../routes";
import { readEndpointStatus, statusOperations } from "../status/metrics";
import { html, page, type SafeHtml } from "./html";

type PriceHealth = NonNullable<Awaited<ReturnType<typeof cachedPriceHealth>>>;

export function storeLaunchState(priceHealth: PriceHealth): { live: string[]; awaiting: string[] } {
  const live: string[] = [];
  const awaiting: string[] = [];
  for (const [store, row] of Object.entries(priceHealth)) {
    (row.canary === null || row.canary.gate_opened_at !== null ? live : awaiting).push(store);
  }
  return { live: live.sort(), awaiting: awaiting.sort() };
}

const PRICE_FRESHNESS_LABELS = {
  fresh: "Fresh",
  stale: "Stale",
  warming: "Warming up",
  pending: "Pending",
  unknown: "Unavailable",
};

async function statusData({ env }: BaseContext) {
  const now = Date.now();
  const [snapshot, priceHealth] = await Promise.all([
    readEndpointStatus(env.DATA, now).catch(() => null),
    cachedPriceHealth(env, now).catch(() => null),
  ]);
  const endpoints = statusOperations(env).map((operation) => {
    const result = snapshot?.endpoints.find(
      ({ method, path }) => method === operation.method && path === operation.path,
    );
    return {
      ...operation,
      uptime_pct: result?.uptime_pct ?? null,
      p95_latency_ms: result?.p95_latency_ms ?? null,
    };
  });
  const live = priceHealth && new Set(storeLaunchState(priceHealth).live);
  const stores =
    priceHealth &&
    Object.entries(priceHealth)
      .map(([store, row]) => {
        const until = row.blocked_until ?? null;
        return {
          summary: {
            store,
            active: live?.has(store) ?? false,
            last_success_at: row.last_success_at,
            canary: row.canary?.status ?? null,
            canary_checked_at: row.canary?.last_run_at ?? null,
          },
          freshness: PRICE_FRESHNESS_LABELS[row.price_freshness],
          backoffUntil:
            row.state === "blocked" && until !== null && Date.parse(until) > now ? until : null,
        };
      })
      .sort((a, b) => a.summary.store.localeCompare(b.summary.store));
  return {
    window_start: snapshot && new Date(snapshot.start).toISOString(),
    window_end: snapshot && new Date(snapshot.end).toISOString(),
    endpoints,
    stores,
  };
}

export async function statusJson(c: BaseContext): Promise<Response> {
  const { stores, ...data } = await statusData(c);
  return json(
    { ...data, stores: stores?.map(({ summary }) => summary) ?? null },
    stores === null && data.window_end === null ? 503 : 200,
  );
}

function time(value: string | null, empty = "Awaiting first collect") {
  return value === null
    ? empty
    : html`<time datetime="${value}">${value.slice(0, 16).replace("T", " ")} UTC</time>`;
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
  return page(
    {
      title: "Status · Game Data API",
      description: "Endpoint uptime and latency and store price freshness for Game Data API.",
      path: "/status",
      cache: "no-store",
      status: stores === null && window_end === null ? 503 : 200,
    },
    html`
    <h1>Game Data API status</h1>
    <p><a href="/v1/status">Status JSON</a></p>
    <h2>API endpoints</h2>
    ${
      window_end
        ? html`<p>${time(window_start)} to ${time(window_end)}. Uptime is the share of observed requests that succeeded, excluding client errors and disconnects. P95 is the time to a successful response. API-key routes are measured from the request reaching the gateway until the response is ready. Other pages use Worker wall time.</p>
        ${statusTable(
          "Endpoint uptime and latency",
          ["Endpoint", "Uptime", "P95 latency"],
          endpoints.map(
            (endpoint) => html`
          <tr><th scope="row"><code>${endpoint.method} ${endpoint.path}</code></th>
          <td>${endpoint.uptime_pct === null ? "—" : `${endpoint.uptime_pct.toFixed(2)}%`}</td>
          <td>${endpoint.p95_latency_ms === null ? "—" : `${Math.round(endpoint.p95_latency_ms)} ms`}</td></tr>`,
          ),
        )}`
        : html`<p>Endpoint measurements are currently unavailable.</p>`
    }
    <h2>Store prices</h2>
    <p>Freshness reflects price confirmations in the 24 hours before the latest snapshot. Stores awaiting launch are still in canary testing.</p>
    ${
      stores === null
        ? html`<p>Store freshness is currently unavailable.</p>`
        : statusTable(
            "Store price status",
            [
              "Store",
              "Collection back-off",
              "Price freshness",
              "Last successful collect",
              "Canary",
            ],
            stores.map(
              ({ summary, freshness, backoffUntil }) => html`
        <tr><th scope="row">${summary.store}${!summary.active && html` <span class="muted">(awaiting launch)</span>`}</th>
        <td>${backoffUntil === null ? "No active back-off" : html`Paused until ${time(backoffUntil)}`}</td>
        <td>${freshness}</td><td>${time(summary.last_success_at)}</td><td>${summary.canary ?? "—"}</td></tr>`,
            ),
          )
    }
  `,
  );
}
