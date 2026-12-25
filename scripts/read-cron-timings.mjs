const API = "https://api.cloudflare.com/client/v4";
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const EVENT_LIMIT = 100;
const CRON_MINUTE_MS = 7 * 60_000;
const ERROR_CLASSES = ["d1_busy", "d1_error", "r2", "subrequests", "timeout", "other"];
const UNCLASSIFIED = "unclassified";

class CronTimingError extends Error {}

const invocationQuery = `query CronTimings($account: String!, $worker: String!, $from: Time!, $to: Time!) {
  viewer { accounts(filter: { accountTag: $account }) {
    workersInvocationsAdaptive(limit: 1, filter: { scriptName: $worker, eventType: "cron", isPreview: 0,
      datetime_geq: $from, datetime_lt: $to }) {
      sum { requests }
      quantiles { wallTimeP50 wallTimeP95 }
    }
  } }
}`;

async function query(label, path, token, body) {
  let response;
  try {
    response = await fetch(`${API}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new CronTimingError(`${label}: request failed`);
  }
  if (!response.ok) throw new CronTimingError(`${label}: HTTP ${response.status}`);
  let value;
  try {
    value = await response.json();
  } catch {
    throw new CronTimingError(`${label}: invalid JSON response`);
  }
  if (value?.success === false || value?.errors?.length)
    throw new CronTimingError(`${label}: query failed`);
  return value;
}

function stats(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const percentile = (fraction) => sorted[Math.ceil(sorted.length * fraction) - 1] ?? null;
  return { samples: values.length, p50: percentile(0.5), p95: percentile(0.95) };
}

function duration(value) {
  return Number.isFinite(value) && value >= 0;
}

function count(value) {
  return Number.isInteger(value) && value >= 0;
}

async function main() {
  const [worker, day, extra] = process.argv.slice(2);
  const from = Date.parse(`${day}T00:00:00Z`);
  const to = from + DAY_MS;
  if (
    !/^game-data-api-(staging|production)$/.test(worker) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    !Number.isFinite(from) ||
    new Date(from).toISOString().slice(0, 10) !== day ||
    to > Date.now() ||
    extra
  ) {
    throw new CronTimingError(
      "Usage: node scripts/read-cron-timings.mjs game-data-api-{staging|production} YYYY-MM-DD (completed UTC day)",
    );
  }
  const { CF_ACCOUNT_ID: account, CF_ANALYTICS_TOKEN, CF_OBSERVABILITY_TOKEN } = process.env;
  if (!/^[a-f0-9]{32}$/.test(account ?? "") || !CF_ANALYTICS_TOKEN || !CF_OBSERVABILITY_TOKEN) {
    throw new CronTimingError("Set CF_ACCOUNT_ID, CF_ANALYTICS_TOKEN and CF_OBSERVABILITY_TOKEN");
  }
  const filter = (key, value) => ({ key, value, type: "string", operation: "eq" });
  const start = new Date(from).toISOString();
  const end = new Date(to).toISOString();
  const [logs, analytics] = await Promise.all([
    query(
      "Workers Logs",
      `/accounts/${account}/workers/observability/telemetry/query`,
      CF_OBSERVABILITY_TOKEN,
      {
        queryId: "gda-cron-timings",
        dry: true,
        view: "events",
        limit: EVENT_LIMIT,
        timeframe: { from, to },
        parameters: {
          filters: [
            filter("$metadata.service", worker),
            filter("$workers.eventType", "scheduled"),
            filter("event", "cron_summary"),
          ],
        },
      },
    ),
    query("Workers Analytics", "/graphql", CF_ANALYTICS_TOKEN, {
      query: invocationQuery,
      variables: { account, worker, from: start, to: end },
    }),
  ]);
  const events = logs.result?.events;
  const invocations = analytics.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
  if (
    !Array.isArray(events?.events) ||
    !count(events.count) ||
    events.events.length >= EVENT_LIMIT ||
    events.count > events.events.length ||
    !Array.isArray(invocations) ||
    invocations.length > 1
  ) {
    throw new CronTimingError("Incomplete Workers Logs or Analytics result");
  }

  const jobs = new Map();
  const handlerWalls = [];
  const payloadSizes = [];
  const builds = new Set();
  const slots = new Set();
  const mappingUsage = { samples: 0, d1_rows_read: 0, r2_heads: 0, r2_puts: 0 };
  for (const { source, timestamp } of events.events) {
    if (!Number.isFinite(timestamp)) throw new CronTimingError("Invalid cron log timestamp");
    if (timestamp < from || timestamp >= to) continue;
    if (
      source?.event !== "cron_summary" ||
      typeof source.build !== "string" ||
      !Number.isInteger(source.scheduled_time) ||
      !duration(source.wall_ms) ||
      !Array.isArray(source.jobs) ||
      source.jobs.length === 0
    ) {
      throw new CronTimingError("Invalid cron summary");
    }
    const seen = new Set();
    for (const {
      name,
      outcome,
      error_class,
      wall_ms,
      d1_rows_read,
      d1_rows_written,
      r2_heads,
      r2_puts,
    } of source.jobs) {
      if (
        typeof name !== "string" ||
        seen.has(name) ||
        !["fulfilled", "rejected"].includes(outcome) ||
        !duration(wall_ms) ||
        wall_ms > source.wall_ms ||
        (error_class !== undefined &&
          (outcome !== "rejected" || !ERROR_CLASSES.includes(error_class)))
      ) {
        throw new CronTimingError("Invalid cron job timing");
      }
      seen.add(name);
      const job = jobs.get(name) ?? {
        walls: [],
        rejected: 0,
        rejected_by_class: {},
        rowsRead: [],
        rowsWritten: [],
      };
      job.walls.push(wall_ms);
      if (outcome === "rejected") {
        job.rejected++;
        const errorClass = error_class ?? UNCLASSIFIED;
        job.rejected_by_class[errorClass] = (job.rejected_by_class[errorClass] ?? 0) + 1;
      }
      jobs.set(name, job);
      const mapping =
        name === "mapping_status" && outcome === "fulfilled" && d1_rows_read !== undefined;
      if (mapping && d1_rows_written === undefined) {
        job.rowsRead.push(d1_rows_read);
      } else if (d1_rows_read !== undefined || d1_rows_written !== undefined) {
        if (!count(d1_rows_read) || !count(d1_rows_written))
          throw new CronTimingError("Invalid cron job D1 row counts");
        job.rowsRead.push(d1_rows_read);
        job.rowsWritten.push(d1_rows_written);
      }
      if (mapping) {
        if (![d1_rows_read, r2_heads, r2_puts].every(count)) {
          throw new CronTimingError("Invalid mapping status resource counts");
        }
        mappingUsage.samples++;
        mappingUsage.d1_rows_read += d1_rows_read;
        mappingUsage.r2_heads += r2_heads;
        mappingUsage.r2_puts += r2_puts;
      }
    }
    handlerWalls.push(source.wall_ms);
    payloadSizes.push(Buffer.byteLength(JSON.stringify(source)));
    builds.add(source.build);
    slots.add(source.scheduled_time);
  }
  const rankedJobs = [...jobs]
    .map(([name, job]) => ({
      name,
      wall_ms: stats(job.walls),
      d1_rows_read: stats(job.rowsRead),
      d1_rows_written: stats(job.rowsWritten),
      rejected: job.rejected,
      rejected_by_class: Object.fromEntries(
        Object.entries(job.rejected_by_class).sort(([a], [b]) => a.localeCompare(b)),
      ),
    }))
    .sort((a, b) => b.wall_ms.p95 - a.wall_ms.p95 || a.name.localeCompare(b.name));
  const [invocation] = invocations;
  const requests = invocation ? invocation.sum?.requests : null;
  const { wallTimeP50, wallTimeP95 } = invocation?.quantiles ?? {};
  if (invocation && (!count(requests) || !duration(wallTimeP50) || !duration(wallTimeP95))) {
    throw new CronTimingError("Invalid cron invocation analytics");
  }
  const expectedSlots = Array.from({ length: 24 }, (_, i) => from + i * HOUR_MS + CRON_MINUTE_MS);
  const missingSlots = expectedSlots.filter((slot) => !slots.has(slot));
  const complete =
    missingSlots.length === 0 &&
    handlerWalls.length === 24 &&
    requests === 24 &&
    rankedJobs.every((job) => job.wall_ms.samples === 24);
  const rowsComplete =
    rankedJobs.length > 0 &&
    rankedJobs.every(
      (job) =>
        job.d1_rows_read.samples === job.wall_ms.samples &&
        job.d1_rows_written.samples === job.wall_ms.samples,
    );
  console.log(
    JSON.stringify(
      {
        worker,
        utc_window: { from: start, to: end },
        builds: [...builds].sort(),
        complete,
        d1_rows_reported_by_every_job: rowsComplete,
        missing_scheduled_slots: missingSlots.map((slot) => new Date(slot).toISOString()),
        invocation_wall_ms: {
          requests,
          p50: invocation ? wallTimeP50 / 1_000 : null,
          p95: invocation ? wallTimeP95 / 1_000 : null,
        },
        handler_wall_ms: stats(handlerWalls),
        jobs: rankedJobs,
        mapping_status_usage: mappingUsage.samples > 0 ? mappingUsage : null,
        slowest_observed_job_by_wall_p95: rankedJobs[0]?.name ?? null,
        heaviest_observed_job_by_d1_rows_read_p95:
          rankedJobs
            .filter((job) => job.d1_rows_read.p95 !== null)
            .toSorted(
              (a, b) => b.d1_rows_read.p95 - a.d1_rows_read.p95 || a.name.localeCompare(b.name),
            )[0]?.name ?? null,
        logging_overhead: {
          events: payloadSizes.length,
          payload_bytes: {
            ...stats(payloadSizes),
            total: payloadSizes.reduce((sum, size) => sum + size, 0),
          },
        },
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(error instanceof CronTimingError ? error.message : "Could not read cron timings");
  process.exitCode = 1;
});
