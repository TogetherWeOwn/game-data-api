import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";

const api = "https://api.cloudflare.com/client/v4";
const worker = "game-data-api-production";
const features = ["catalog-mapping", "steam-news"];
const tag = (feature) => `game-data-api:live:${feature}`;
const dayMs = 86_400_000;
const ingestionLag = 300_000;
const eventLimit = 100;
const usdPerNeuron = 0.011 / 1_000;
const neuronsPerMillionTokens = new Map([
  ["@cf/cloudflare/clef", 21_818],
  ["@cf/cloudflare/clef-flash", 3_455],
]);
const accountId = z.string().regex(/^[a-f0-9]{32}$/);
const count = z.number().int().nonnegative();
const quantity = z.number().nonnegative();
const optionalQuantity = quantity.nullable();
const dayStart = (day) => Date.parse(`${day}T00:00:00Z`);
const iso = (ms) => new Date(ms).toISOString();
const utcDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (value) => Number.isFinite(dayStart(value)) && iso(dayStart(value)).slice(0, 10) === value,
  );
const usage = z
  .object({ calls: count, inputTokens: count, neurons: quantity })
  .refine((value) => value.calls > 0 || (value.inputTokens === 0 && value.neurons === 0));
const calls = z
  .object({
    attempted: count,
    succeeded: count,
    failed: count,
    callsWithInputTokens: count,
    inputTokens: count,
    estimatedNeurons: optionalQuantity,
  })
  .refine(
    (row) =>
      row.attempted === row.succeeded + row.failed && row.callsWithInputTokens <= row.succeeded,
  );
const coverageInterval = z
  .object({ from: z.iso.datetime(), through: z.iso.datetime() })
  .refine(({ from, through }) => Date.parse(from) < Date.parse(through));
const capture = z.object({
  account: accountId,
  day: utcDay,
  coverage: coverageInterval.nullable(),
  accountUsage: usage,
  features: z.record(z.enum(features), z.object({ calls, provider: usage })),
});
const emptyUsage = { calls: 0, inputTokens: 0, neurons: 0 };
const apiUsage = z.object({
  count,
  sum: z.object({ totalInputTokens: count, totalNeurons: quantity }),
});
const equals = (key, value) => ({ key, value, type: "string", operation: "eq" });

async function post(path, token, body, request) {
  const response = await request(`${api}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify(body),
  });
  const source = path === "/graphql" ? "Workers AI Analytics" : "Workers Logs";
  if (!response.ok) throw new Error(`${source} returned HTTP ${response.status}`);
  const result = await response.json();
  if (result?.success === false || result?.errors?.length)
    throw new Error(`${source} query failed`);
  return result;
}

async function readCalls(account, token, from, to, request) {
  const result = await post(
    `/accounts/${account}/workers/observability/telemetry/query`,
    token,
    {
      queryId: "gda-workers-ai-cost",
      dry: true,
      view: "events",
      limit: eventLimit,
      timeframe: { from, to },
      parameters: {
        filters: [
          equals("$metadata.service", worker),
          equals("$metadata.type", "cf-worker"),
          equals("event", "workers_ai_call"),
        ],
      },
    },
    request,
  );
  const { count: total, events } = result?.result?.events ?? {};
  if (
    result?.success !== true ||
    !Array.isArray(events) ||
    !count.safeParse(total).success ||
    total < events.length
  ) {
    throw new Error("Workers Logs returned an invalid result");
  }
  if (total !== events.length || events.length >= eventLimit) {
    if (to - from <= 1000) throw new Error("Workers Logs results were truncated");
    const mid = Math.floor((from + to) / 2);
    return [
      ...(await readCalls(account, token, from, mid, request)),
      ...(await readCalls(account, token, mid, to, request)),
    ];
  }
  const knownTags = features.map(tag);
  return events.flatMap(({ source, timestamp, $metadata }) => {
    if (
      $metadata?.service !== worker ||
      $metadata.type !== "cf-worker" ||
      source?.event !== "workers_ai_call" ||
      !knownTags.includes(source.tag) ||
      typeof source.model !== "string" ||
      !["succeeded", "failed"].includes(source.outcome) ||
      (source.inputTokens != null &&
        (!count.safeParse(source.inputTokens).success || source.outcome === "failed")) ||
      !Number.isSafeInteger(timestamp) ||
      timestamp < from ||
      timestamp > to
    ) {
      throw new Error("Workers Logs returned an invalid AI call");
    }
    return timestamp < to ? [source] : [];
  });
}

async function readUsage(account, token, day, request) {
  // Query each tag separately so a request with multiple tags elsewhere in the account cannot multiply totals.
  const aggregate = (
    filter,
  ) => `aiInferenceAdaptiveGroups(limit: 1, filter: { date: $day ${filter} }) {
    count sum { totalInputTokens totalNeurons }
  }`;
  const result = await post(
    "/graphql",
    token,
    {
      query: `query GdaAiUsage($account: String!, $day: Date!) { viewer { accounts(filter: { accountTag: $account }) {
      accountUsage: ${aggregate("")}
      ${features.map((feature, i) => `feature${i}: ${aggregate(`tag: "${tag(feature)}"`)}`).join("\n")}
    } } }`,
      variables: { account, day },
    },
    request,
  );
  const accounts = result?.data?.viewer?.accounts;
  if (accounts?.length !== 1) throw new Error("Workers AI Analytics returned no unique account");
  const sums = (rows) => {
    const [row] = z.array(apiUsage).max(1).parse(rows);
    return row
      ? { calls: row.count, inputTokens: row.sum.totalInputTokens, neurons: row.sum.totalNeurons }
      : emptyUsage;
  };
  return {
    accountUsage: sums(accounts[0].accountUsage),
    byFeature: Object.fromEntries(
      features.map((feature, i) => [feature, sums(accounts[0][`feature${i}`])]),
    ),
  };
}

function summarizeCalls(events) {
  const measured = events.filter((event) => event.inputTokens != null);
  const succeeded = events.filter((event) => event.outcome === "succeeded").length;
  return {
    attempted: events.length,
    succeeded,
    failed: events.length - succeeded,
    callsWithInputTokens: measured.length,
    inputTokens: measured.reduce((sum, event) => sum + event.inputTokens, 0),
    estimatedNeurons: measured.every((event) => neuronsPerMillionTokens.has(event.model))
      ? measured.reduce(
          (sum, event) =>
            sum + (event.inputTokens * neuronsPerMillionTokens.get(event.model)) / 1_000_000,
          0,
        )
      : null,
  };
}

export async function captureDay({
  day,
  coverage = null,
  account,
  analyticsToken,
  logsToken,
  now = Date.now(),
  request = fetch,
}) {
  const from = dayStart(utcDay.parse(day));
  const to = from + dayMs;
  const interval = coverageInterval.nullable().parse(coverage);
  if (
    !accountId.safeParse(account).success ||
    !analyticsToken ||
    !logsToken ||
    from < now - 7 * dayMs ||
    to > now - ingestionLag ||
    (interval && Date.parse(interval.through) > now)
  ) {
    throw new Error(
      "Specify a retained, completed UTC day, past coverage timestamps and Cloudflare read credentials",
    );
  }
  const [events, { accountUsage, byFeature }] = await Promise.all([
    readCalls(account, logsToken, from, to, request),
    readUsage(account, analyticsToken, day, request),
  ]);
  return capture.parse({
    account,
    day,
    coverage: interval,
    accountUsage,
    features: Object.fromEntries(
      features.map((feature) => [
        feature,
        {
          calls: summarizeCalls(events.filter((event) => event.tag === tag(feature))),
          provider: byFeature[feature],
        },
      ]),
    ),
  });
}

const ledgerRow = z
  .object({
    BillingAccountId: accountId,
    BillingCurrency: z.literal("USD"),
    PricingUnit: z.literal("Count"),
    ConsumedUnit: z.enum(["", "Count"]),
    ResourceId: z.union([z.literal(""), z.null()]).optional(),
    ConsumedQuantity: quantity,
    PricingQuantity: quantity,
    BilledCost: quantity,
  })
  .refine(
    (row) =>
      row.PricingQuantity <= row.ConsumedQuantity &&
      (row.PricingQuantity > 0 || row.BilledCost === 0),
  );

function billDay(rows, day, account) {
  const from = dayStart(day);
  const to = from + dayMs;
  const dailyRows = rows.filter(
    (row) =>
      /neurons/i.test(row?.ServiceName ?? "") &&
      Date.parse(row.ChargePeriodStart) < to &&
      Date.parse(row.ChargePeriodEnd) > from,
  );
  if (!dailyRows.length) return { gap: "missing_ledger_day", ledger: null };
  // Cloudflare currently returns one account-wide Regular Twitch Neurons row per UTC day.
  const [row] = dailyRows;
  if (
    dailyRows.length !== 1 ||
    row.ServiceName !== "Regular Twitch Neurons (RTN)" ||
    Date.parse(row.ChargePeriodStart) !== from ||
    Date.parse(row.ChargePeriodEnd) !== to ||
    row.BillingAccountId !== account ||
    !ledgerRow.safeParse(row).success
  ) {
    return { gap: "unsupported_ledger_scope_or_unit", ledger: null };
  }
  return {
    gap: null,
    ledger: {
      consumedNeurons: row.ConsumedQuantity,
      pricedNeurons: row.PricingQuantity,
      billedUsd: row.BilledCost,
    },
  };
}

export function reconcile(captures, billing = []) {
  const days = z
    .array(capture)
    .min(1)
    .max(7)
    .parse(captures)
    .sort((a, b) => a.day.localeCompare(b.day));
  const start = dayStart(days[0].day);
  if (
    days.some(
      ({ day, account }, i) => dayStart(day) !== start + i * dayMs || account !== days[0].account,
    )
  ) {
    throw new Error("Use contiguous UTC days from one account");
  }
  const rows = billing.flatMap((cycle) => {
    if (cycle?.success !== true || cycle.errors?.length || !Array.isArray(cycle.result)) {
      throw new Error("Use successful Cloudflare v1 Billable Usage receipts");
    }
    return cycle.result;
  });
  const daily = days.map((day) => {
    const from = dayStart(day.day);
    const fullCoverage =
      day.coverage !== null &&
      Date.parse(day.coverage.from) <= from &&
      Date.parse(day.coverage.through) >= from + dayMs;
    const { gap, ledger } = billDay(rows, day.day, day.account);
    const accountNeuronGap = ledger ? day.accountUsage.neurons - ledger.consumedNeurons : null;
    const taggedNeurons = features.reduce(
      (sum, feature) => sum + day.features[feature].provider.neurons,
      0,
    );
    const taggedCalls = features.reduce(
      (sum, feature) => sum + day.features[feature].provider.calls,
      0,
    );
    const commonGaps = [
      ...(!fullCoverage ? ["incomplete_measurement_window"] : []),
      ...(gap ? [gap] : []),
      ...(accountNeuronGap !== null && Math.abs(accountNeuronGap) > 0.5
        ? ["account_neuron_mismatch"]
        : []),
      ...(taggedNeurons - day.accountUsage.neurons > 1e-8 || taggedCalls > day.accountUsage.calls
        ? ["tagged_usage_exceeds_account"]
        : []),
    ];
    const byFeature = Object.fromEntries(
      features.map((feature) => {
        const { calls, provider } = day.features[feature];
        const callGap = calls.attempted - provider.calls;
        const inputTokenGap =
          calls.callsWithInputTokens === calls.attempted
            ? calls.inputTokens - provider.inputTokens
            : null;
        const missingNeurons = provider.neurons === 0 && provider.calls > 0;
        const gaps = [
          ...commonGaps,
          ...(callGap !== 0 ? ["call_count_mismatch"] : []),
          ...(inputTokenGap !== null && inputTokenGap !== 0 ? ["input_token_mismatch"] : []),
          ...(missingNeurons ? ["missing_provider_neurons"] : []),
        ];
        return [
          feature,
          {
            calls,
            provider,
            callGap,
            inputTokenGap,
            gaps,
            grossRatedUsd:
              !missingNeurons && (provider.calls > 0 || (fullCoverage && calls.attempted === 0))
                ? provider.neurons * usdPerNeuron
                : null,
            attributableUsd: gaps.length
              ? null
              : provider.neurons === 0
                ? 0
                : ledger.billedUsd * (provider.neurons / day.accountUsage.neurons),
          },
        ];
      }),
    );
    return {
      day: day.day,
      fullCoverage,
      coverage: day.coverage,
      accountUsage: day.accountUsage,
      ledger,
      accountNeuronGap,
      features: byFeature,
    };
  });
  const amounts = Object.fromEntries(
    features.map((feature) => {
      const costs = daily.map((day) => day.features[feature].attributableUsd);
      return [
        feature,
        costs.includes(null) ? null : costs.reduce((sum, amount) => sum + amount, 0),
      ];
    }),
  );
  const costs = Object.values(amounts);
  const ai = costs.includes(null)
    ? null
    : {
        usdCents: Math.round(100 * costs.reduce((sum, amount) => sum + amount, 0)),
        basis: "billing_attribution",
      };
  return {
    worker,
    start: iso(start),
    end: iso(start + daily.length * dayMs),
    daily,
    attributableUsd: amounts,
    ai,
  };
}

async function main() {
  const [command, first, second, ...rest] = process.argv.slice(2);
  if (command === "capture" && first && second && (rest.length === 0 || rest.length === 2)) {
    const {
      CF_ACCOUNT_ID: account,
      CF_ANALYTICS_TOKEN: analyticsToken,
      CF_OBSERVABILITY_TOKEN: logsToken,
    } = process.env;
    const coverage = rest.length ? { from: rest[0], through: rest[1] } : null;
    const snapshot = await captureDay({ day: first, coverage, account, analyticsToken, logsToken });
    await writeFile(second, JSON.stringify(snapshot, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    return;
  }
  if (command === "reconcile" && first && rest.length <= 1) {
    const json = async (path) => JSON.parse(await readFile(path, "utf8"));
    const captured = await json(first);
    const billing = await Promise.all([second, ...rest].filter(Boolean).map(json));
    console.log(
      JSON.stringify(reconcile(Array.isArray(captured) ? captured : [captured], billing), null, 2),
    );
    return;
  }
  throw new Error(
    "Use capture YYYY-MM-DD OUT.json [COVERED_FROM_UTC COVERED_THROUGH_UTC] or reconcile CAPTURES.json [BILLING_CYCLE.json ...]",
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    console.error(
      error instanceof z.ZodError || error instanceof SyntaxError
        ? "Invalid Workers AI capture or provider aggregate"
        : error.message,
    );
    process.exitCode = 1;
  }
}
