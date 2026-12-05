// Local-only Worker entry for scripts/replay-home-line-ledger.mjs. It runs the real Worker with its
// D1, R2, queue and metering bindings wrapped in counters, so a replayed collector run reports
// what it would cost in production. Never deployed: wrangler.jsonc points at src/index.ts.
// Durable Object calls are not metered: signed ingest authenticates with the collector key, so it
// never calls the per-account limiter or the image mirror.
import worker from "../src/index";
import { archiveDay } from "../src/prices/archive";
import { adapterFor } from "../src/prices/engine";
import type { WorkerEnv } from "../src/env";

export { AccountLimiter, IgdbImageMirror } from "../src/index";

interface Meter {
  d1: { statements: number; rowsRead: number; rowsWritten: number; unmetered: number };
  r2: { classA: number; classB: number; free: number; ops: Record<string, number> };
  queues: Record<string, { messages: number; kinds: Record<string, number> }>;
  queueInvocations: number;
  metering: number;
  ai: number;
  ingest: Record<string, number>;
  rejections: Record<string, number>;
}

const fresh = (): Meter => ({
  d1: { statements: 0, rowsRead: 0, rowsWritten: 0, unmetered: 0 },
  r2: { classA: 0, classB: 0, free: 0, ops: {} },
  queues: {},
  queueInvocations: 0,
  metering: 0,
  ai: 0,
  ingest: {},
  rejections: {},
});
let meter = fresh();

const bump = (counts: Record<string, number>, key: string, by = 1) => {
  counts[key] = (counts[key] ?? 0) + by;
};

function record<T extends D1Result>(result: T): T {
  meter.d1.statements += 1;
  meter.d1.rowsRead += result.meta?.rows_read ?? 0;
  meter.d1.rowsWritten += result.meta?.rows_written ?? 0;
  return result;
}

type Wrapped = D1PreparedStatement & { real: D1PreparedStatement };

function statement(real: D1PreparedStatement): Wrapped {
  const wrapped = {
    real,
    bind: (...values: unknown[]) => statement(real.bind(...values)),
    run: async () => record(await real.run()),
    all: async () => record(await real.all()),
    // first() returns no meta: read every row through all() and keep the first, as D1 does.
    first: async (column?: string) => {
      const row = (record(await real.all()).results[0] ?? null) as Record<string, unknown> | null;
      if (column === undefined || row === null) return row;
      if (!(column in row)) throw new Error(`D1_COLUMN_NOTFOUND: ${column}`);
      return row[column];
    },
    raw: (options?: { columnNames?: boolean }) => {
      meter.d1.unmetered += 1;
      return real.raw(options as { columnNames: true });
    },
  };
  return wrapped as unknown as Wrapped;
}

function database(real: D1Database | D1DatabaseSession): D1Database {
  const wrapped = {
    prepare: (sql: string) => statement(real.prepare(sql)),
    batch: async (statements: D1PreparedStatement[]) => {
      const results = await real.batch(statements.map((s) => (s as Wrapped).real ?? s));
      results.forEach(record);
      return results;
    },
    exec: (query: string) => {
      meter.d1.unmetered += 1;
      return (real as D1Database).exec(query);
    },
    withSession: (constraint?: string) => {
      const session = (real as D1Database).withSession(constraint as D1SessionConstraint);
      return Object.assign(database(session), { getBookmark: () => session.getBookmark() });
    },
    dump: () => (real as D1Database).dump(),
  };
  return wrapped as unknown as D1Database;
}

// R2 pricing classes: writes, lists and multipart calls are Class A, reads Class B, deletes free.
// resumeMultipartUpload only builds a handle locally, so it is not billed; its part calls are.
const CLASS_A = new Set(["put", "list", "createMultipartUpload", "uploadPart", "complete"]);
const UNBILLED = new Set(["delete", "abort", "resumeMultipartUpload"]);
function metered<T extends object>(real: T): T {
  return new Proxy(real, {
    get(target, property) {
      const value = Reflect.get(target, property);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const name = String(property);
        if (UNBILLED.has(name)) meter.r2.free += 1;
        else if (CLASS_A.has(name)) meter.r2.classA += 1;
        else meter.r2.classB += 1;
        bump(meter.r2.ops, name);
        const result = value.apply(target, args) as unknown;
        if (name === "resumeMultipartUpload") return metered(result as R2MultipartUpload);
        if (name === "createMultipartUpload") return (result as Promise<R2MultipartUpload>).then(metered);
        return result;
      };
    },
  });
}
const bucket = (real: R2Bucket): R2Bucket => metered(real);

function queue(name: string, real: Queue | undefined): Queue | undefined {
  if (real === undefined) return undefined;
  const count = (bodies: unknown[]) => {
    const entry = (meter.queues[name] ??= { messages: 0, kinds: {} });
    entry.messages += bodies.length;
    for (const body of bodies) bump(entry.kinds, String((body as { kind?: unknown })?.kind ?? "?"));
  };
  return {
    send: (body: unknown, options?: QueueSendOptions) => {
      count([body]);
      return real.send(body, options);
    },
    sendBatch: (messages: Iterable<MessageSendRequest>, options?: QueueSendBatchOptions) => {
      const list = [...messages];
      count(list.map((message) => message.body));
      return real.sendBatch(list, options);
    },
  } as Queue;
}

const wrappedEnvs = new WeakMap<object, WorkerEnv>();
function wrap(env: WorkerEnv): WorkerEnv {
  let wrapped = wrappedEnvs.get(env);
  if (wrapped === undefined) {
    wrapped = {
      ...env,
      DB: database(env.DB),
      DATA: bucket(env.DATA),
      REFRESH_QUEUE: queue("refresh", env.REFRESH_QUEUE)!,
      PRICE_ALERT_QUEUE: queue("alerts", env.PRICE_ALERT_QUEUE),
      STEAM_NEWS_QUEUE: queue("news", env.STEAM_NEWS_QUEUE),
      METERING: { writeDataPoint: () => void (meter.metering += 1) } as unknown as AnalyticsEngineDataset,
      AI: { run: async () => { meter.ai += 1; throw new Error("Workers AI is off in the replay"); } } as unknown as Ai,
    } as WorkerEnv;
    wrappedEnvs.set(env, wrapped);
  }
  return wrapped;
}

async function control(url: URL, env: WorkerEnv): Promise<Response> {
  if (url.pathname === "/__replay/meter") {
    const snapshot = meter;
    if (url.searchParams.has("reset")) meter = fresh();
    return Response.json(snapshot);
  }
  if (url.pathname === "/__replay/plan") {
    const adapter = adapterFor(url.searchParams.get("store") ?? "");
    if (adapter === null) return Response.json(null, { status: 404 });
    return Response.json({
      mode: adapter.mode,
      fetchStep: adapter.fetchStep,
      regions: adapter.regions.map((region) => region.code),
      sweepEveryMs: adapter.mode === "listing" ? adapter.sweepEveryMs : null,
      hotSweepEveryMs: adapter.hotListingPlan !== undefined ? (adapter.hotSweepEveryMs ?? null) : null,
      canary: adapter.canary !== undefined,
    });
  }
  if (url.pathname === "/__replay/archive") {
    const totals = await archiveDay(wrap(env), url.searchParams.get("store") ?? "", url.searchParams.get("day") ?? "");
    return Response.json(totals);
  }
  return new Response("not found", { status: 404 });
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/__replay/")) return control(url, env);
    const response = await worker.fetch(request, wrap(env), ctx);
    if (url.pathname.startsWith("/v1/ingest/")) {
      bump(meter.ingest, String(response.status));
      if (response.status >= 400) {
        const code = await response.clone().json().then((body) => (body as { error?: { code?: string } })?.error?.code, () => undefined);
        bump(meter.rejections, `${response.status} ${code ?? "?"}`);
      }
    }
    return response;
  },
  async queue(batch: MessageBatch<unknown>, env: WorkerEnv): Promise<void> {
    meter.queueInvocations += 1;
    return worker.queue(batch, wrap(env));
  },
} satisfies ExportedHandler<WorkerEnv>;
