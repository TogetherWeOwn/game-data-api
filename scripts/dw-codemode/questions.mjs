// Freeze this cohort before collecting the staging data or scoring either arm.
// Each expected answer is derived independently of the model from the same raw snapshot.
export const datasets = {
  health: "GET /v1/health. prices is keyed by store (price_freshness, fetch_step, state, last_success_at, optional blocked_until, optional canary with status and gate_opened_at). Also catalog, igdbDump, billing.",
  refresh: "UTC day and rows from price_refresh_day: store, region, bookkeeping_batches, failures. Seed rows excluded.",
  mapping: "coverage rows (store, priced, mapped) and pending rows (provider, pending). A missing aggregate represents zero.",
  queue: "Cloudflare staging refresh queue over three completed 5-minute buckets. samples contain dimensions.datetimeFiveMinutes and avg.messages. Missing buckets are unobserved.",
  errors: "Cloudflare staging Worker error groups for the previous 24h. Each group has dimensions.eventType, status, httpResponseStatus and sum.requests. Includes HTTP 5xx and unsuccessful invocations excluding client disconnects.",
};

const mappingStores = ["battlenet", "ea", "ubisoft"];
const alphabetic = ([a], [b]) => a.localeCompare(b);

export const questions = [
  {
    id: "freshness", sources: ["health"],
    prompt: "Which stores have pending or stale 24-hour price freshness? Return {pending: string[], stale: string[]} sorted by store.",
    expected: ({ health }) => Object.fromEntries(["pending", "stale"].map((state) => [state,
      Object.entries(health.prices).filter(([, row]) => row.price_freshness === state).map(([store]) => store).sort(),
    ])),
  },
  {
    id: "collectors", sources: ["health", "refresh"],
    prompt: "Which stores routed through home_proxy had failed refresh batches today UTC? Return an object keyed by store with integer failure counts, omitting stores with zero failures.",
    expected: ({ health, refresh }) => {
      const failures = {};
      for (const row of refresh.rows) {
        if (row.failures > 0 && health.prices[row.store]?.fetch_step === "home_proxy") {
          failures[row.store] = (failures[row.store] ?? 0) + row.failures;
        }
      }
      return failures;
    },
  },
  {
    id: "mapping", sources: ["mapping"],
    prompt: "What are the remaining mapping gaps for Battle.net (battlenet), EA and Ubisoft? Return an object keyed by those three store slugs, each with integer fields priced, unmapped (priced minus mapped) and pending (review list count).",
    expected: ({ mapping }) => Object.fromEntries(mappingStores.map((store) => {
      const { priced, mapped } = mapping.coverage.find((row) => row.store === store) ?? { priced: 0, mapped: 0 };
      const pending = mapping.pending.find((row) => row.provider === store)?.pending ?? 0;
      return [store, { priced, unmapped: priced - mapped, pending }];
    })),
  },
  {
    id: "backlog", sources: ["queue"],
    prompt: "How many of the three refresh-queue backlog buckets were reported and how many averaged at least 3,500 messages? Return {observed, overThreshold, sustained}, using null for sustained if no bucket was below threshold but fewer than three were observed.",
    expected: ({ queue }) => {
      const observed = queue.samples.length;
      const overThreshold = queue.samples.filter((row) => row.avg.messages >= 3500).length;
      return { observed, overThreshold, sustained: overThreshold < observed ? false : observed === 3 ? true : null };
    },
  },
  {
    id: "errors", sources: ["errors"],
    prompt: "What were the three highest-volume staging Worker error groups in the last 24 hours? Return an array of {eventType, status, httpResponseStatus, requests}, descending by requests. Break ties by eventType then status alphabetically, then HTTP status numerically (null counts as zero). Return fewer groups if needed.",
    expected: ({ errors }) => errors.groups.map(({ dimensions, sum }) => ({ ...dimensions, requests: sum.requests }))
      .sort((a, b) => b.requests - a.requests || a.eventType.localeCompare(b.eventType) || a.status.localeCompare(b.status)
        || (a.httpResponseStatus ?? 0) - (b.httpResponseStatus ?? 0)).slice(0, 3),
  },
  {
    id: "canary", sources: ["health"],
    prompt: "Which canaries are failing now, and which currently passing canaries have yet to open the six-run gate? Return {failing: string[], passingWithoutGate: string[]} sorted by store.",
    expected: ({ health }) => {
      const sorted = Object.entries(health.prices).sort(alphabetic);
      return {
        failing: sorted.filter(([, row]) => row.canary?.status === "failing").map(([store]) => store),
        passingWithoutGate: sorted.filter(([, row]) => row.canary?.status === "passing" && !row.canary.gate_opened_at).map(([store]) => store),
      };
    },
  },
  {
    id: "blocks", sources: ["health"],
    prompt: "Which price stores are in block backoff? Return an object keyed by blocked store with its blocked_until timestamp, using null when absent.",
    expected: ({ health }) => Object.fromEntries(Object.entries(health.prices)
      .filter(([, row]) => row.state === "blocked").map(([store, row]) => [store, row.blocked_until ?? null])),
  },
  {
    id: "catalog", sources: ["health"],
    prompt: "When did the Steam, GOG and IGDB catalogs last finish refreshing? Return {steam, gog, igdb}, using exact timestamps or null when absent.",
    expected: ({ health }) => Object.fromEntries(["steam", "gog", "igdb"].map((source) => [source, health.catalog[source]?.last_completed_at ?? null])),
  },
  {
    id: "igdb", sources: ["health"],
    prompt: "Did today's IGDB dump access probe succeed? Return the exact {status, last_probe_day} from health.",
    expected: ({ health }) => ({ status: health.igdbDump.status, last_probe_day: health.igdbDump.last_probe_day }),
  },
  {
    id: "billing", sources: ["health"],
    prompt: "Which build is live on staging and did its Stripe mode and webhook verification match expectations? Return {commit, mode, webhook}, copying the exact observed values and using null if webhook is absent.",
    expected: ({ health }) => ({ commit: health.commit, mode: health.billing.mode, webhook: health.billing.webhook ?? null }),
  },
];
