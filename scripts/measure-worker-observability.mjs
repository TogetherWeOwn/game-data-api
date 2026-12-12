const [worker, start, end] = process.argv.slice(2);
const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_ACCOUNT_IDS } = process.env;
const account = CLOUDFLARE_ACCOUNT_ID ?? CLOUDFLARE_ACCOUNT_IDS;
const from = Date.parse(start);
const to = Date.parse(end);
const hour = 60 * 60 * 1000;

if (
  !/^[\w-]+$/.test(worker ?? "") ||
  !/^[a-f0-9]{32}$/.test(account ?? "") ||
  !token ||
  !Number.isFinite(from) ||
  !Number.isFinite(to) ||
  to <= from ||
  to - from > 24 * hour ||
  from < Date.now() - 7 * 24 * hour ||
  to > Date.now()
) {
  process.exitCode = 1;
  console.error(
    "Usage with Workers Observability Read credentials: node scripts/measure-worker-observability.mjs WORKER START_UTC END_UTC (up to 24h within the last 7 days)",
  );
} else {
  const equals = (key, value) => ({ key, operation: "eq", type: typeof value, value });

  async function query(view, timeframe, filters, options = {}) {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${account}/workers/observability/telemetry/query`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          queryId: "gda-observability-volume",
          dry: true,
          view,
          limit: view === "events" ? 100 : 1,
          ...(view === "calculations" && { chartType: "aggregate", skipSeries: true }),
          timeframe,
          parameters: { filters: [equals("$metadata.service", worker), ...filters], ...options },
        }),
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!response.ok)
      throw new Error(`Cloudflare telemetry query returned HTTP ${response.status}`);
    const { success, result } = await response.json();
    if (!success || !result) throw new Error("Cloudflare rejected the telemetry query");
    return result;
  }

  async function measure(filters, timeframe) {
    const count = { operator: "count", alias: "events" };
    const { calculations } = await query("calculations", timeframe, filters, {
      calculations: [count],
    });
    const events = calculations?.[0]?.aggregates?.[0]?.value;
    if (!Number.isSafeInteger(events) || events < 0)
      throw new Error("Cloudflare returned an invalid event count");
    if (!events) return { events, estimatedBytes: 0, sizeSamples: 0 };
    const { events: sample } = await query("events", timeframe, filters);
    const sizes = sample?.events.map((event) => event.$metadata?.eventSize);
    if (!sizes?.length || sizes.some((size) => !Number.isFinite(size) || size <= 0)) {
      throw new Error("Cloudflare returned missing or invalid event sizes");
    }
    const mean = sizes.reduce((total, size) => total + size, 0) / sizes.length;
    return { events, estimatedBytes: Math.round(events * mean), sizeSamples: sizes.length };
  }

  async function summarize() {
    const classes = {
      invocationLogs: [equals("$metadata.type", "cf-worker-event")],
      applicationLogs: [equals("$metadata.type", "cf-worker")],
      spans: [equals("$metadata.type", "span")],
      routinePriceLogs: [
        equals("$metadata.type", "cf-worker"),
        equals("event", "queue_done"),
        {
          kind: "group",
          filterCombination: "or",
          filters: [
            equals("kind", "price.refresh"),
            equals("kind", "price.listing"),
            equals("kind", "price.detail"),
          ],
        },
        equals("attempts", 1),
        equals("outcome.result", "unchanged"),
        equals("outcome.rejected", 0),
      ],
    };
    const bins = Math.ceil((to - from) / (4 * hour));
    const totals = {};
    for (const [label, filters] of Object.entries(classes)) {
      const total = { events: 0, estimatedBytes: 0, sizeSamples: 0 };
      for (let bin = 0; bin < bins; bin += 1) {
        const period = {
          from: from + bin * 4 * hour,
          to: Math.min(to, from + (bin + 1) * 4 * hour),
        };
        const result = await measure(filters, period);
        for (const key of Object.keys(total)) total[key] += result[key];
      }
      totals[label] = total;
    }
    const distinct = {
      operator: "uniq",
      alias: "traces",
      key: "$metadata.traceId",
      keyType: "string",
    };
    const { calculations } = await query("calculations", { from, to }, classes.spans, {
      calculations: [distinct],
    });
    const traces = calculations?.[0]?.aggregates?.[0]?.value;
    if (!Number.isSafeInteger(traces) || traces < 0)
      throw new Error("Cloudflare returned an invalid trace count");
    console.log(JSON.stringify({ worker, start, end, ...totals, traces }, null, 2));
  }

  try {
    await summarize();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
