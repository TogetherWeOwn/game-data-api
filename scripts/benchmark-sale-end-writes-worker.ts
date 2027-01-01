import { d1KeyLoader, KeyResolver } from "../src/auth";
import type { WorkerEnv } from "../src/env";
import { priceRows } from "../src/exports/data";
import { listDeals } from "../src/offers/deals";
import { archiveDay as candidateArchiveDay } from "../src/prices/archive";
import { ADAPTERS } from "../src/prices/engine";
import { productHistoricalLows } from "../src/prices/historical";
import { priceHandlers } from "../src/prices/read";
import { applyOffers as candidateWriter, type ApplyInput } from "../src/prices/refresh";
import type { StoreAdapter } from "../src/prices/types";
import type { RouteContext } from "../src/routes";

type Side = "base" | "candidate" | "ordered";

export interface BenchEnv extends WorkerEnv {
  DB_ordered: D1Database;
  DATA_ordered: R2Bucket;
  DB_base: D1Database;
  DB_candidate: D1Database;
  DATA_base: R2Bucket;
  DATA_candidate: R2Bucket;
  PRICE_ALERT_QUEUE: Queue;
}

interface ApplyRequest {
  kind: "apply";
  side: Side;
  store: string;
  apiSellable?: boolean;
  input: ApplyInput;
}

interface ReadRequest {
  kind: "read";
  side: Side;
  now: number;
  key: string;
  products: readonly { store: string; productId: string; region: string }[];
  archive?: string;
}

type BenchRequest = ApplyRequest | ReadRequest;

interface RecordedStatement {
  rejected?: boolean;
  sql: string | undefined;
  read: number;
  written: number;
  sqlMs: number;
}

const dbOf = (env: BenchEnv, side: Side): D1Database => env[`DB_${side}`];

const dataOf = (env: BenchEnv, side: Side): R2Bucket => env[`DATA_${side}`];

function recordingDb(db: D1Database, statements: RecordedStatement[]): D1Database {
  const record = (sql: string | undefined, meta: D1Meta) => {
    statements.push({
      sql,
      read: meta.rows_read,
      written: meta.rows_written,
      sqlMs: meta.duration,
    });
  };
  const texts = new WeakMap<D1PreparedStatement, string>();
  const raw = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const wrap = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => {
    texts.set(statement, sql);
    const proxy = new Proxy(statement, {
      get(target, property) {
        if (property === "then") return undefined;
        if (property === "bind") {
          return (...binds: unknown[]) => wrap(target.bind(...binds), sql);
        }
        if (property === "run" || property === "all" || property === "first") {
          return async (column?: string) => {
            const result = await target[property === "first" ? "all" : property]();
            record(sql, result.meta);
            if (property !== "first") return result;
            const row = result.results[0];
            if (!row) return null;
            if (column === undefined) return row;
            if (row[column] === undefined) {
              throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`, {
                cause: new Error("Column not found"),
              });
            }
            return row[column];
          };
        }
        throw new TypeError(`Benchmark cannot measure D1PreparedStatement.${String(property)}`);
      },
    });
    raw.set(proxy, statement);
    texts.set(proxy, sql);
    return proxy;
  };
  return new Proxy(db, {
    get(target, property) {
      if (property === "then") return undefined;
      if (property === "prepare") {
        return (sql: string) => wrap(target.prepare(sql), sql);
      }
      if (property === "batch") {
        return async <T = unknown>(list: D1PreparedStatement[]) => {
          const results = await target
            .batch<T>(list.map((item) => raw.get(item) ?? item))
            .catch((error) => {
              for (const inner of list)
                statements.push({
                  sql: texts.get(inner),
                  read: 0,
                  written: 0,
                  sqlMs: 0,
                  rejected: true,
                });
              throw error;
            });
          results.forEach(({ meta }, index) => record(texts.get(list[index]), meta));
          return results;
        };
      }
      throw new TypeError(`Benchmark cannot measure D1Database.${String(property)}`);
    },
  });
}

function recordingQueue(queue: Queue, alerts: unknown[]): Queue {
  return new Proxy(queue, {
    get(target, property) {
      if (property === "send") {
        return async (body: unknown, options?: QueueSendOptions) => {
          alerts.push(body);
          return target.send(body, options);
        };
      }
      if (property === "sendBatch") {
        return async (messages: Iterable<MessageSendRequest>, options?: QueueSendBatchOptions) => {
          const list = [...messages];
          alerts.push(...list.map((message) => message.body));
          return target.sendBatch(list, options);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function readStoredObject(key: string, object: R2ObjectBody): Promise<string> {
  const encoding = object.httpMetadata?.contentEncoding;
  if (encoding !== undefined && encoding !== "gzip") {
    throw new Error(`Unsupported R2 contentEncoding ${JSON.stringify(encoding)} for ${key}`);
  }
  const buffer = await object.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const isGzip = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (encoding === "gzip" && !isGzip) {
    throw new Error(`R2 object ${key} declares gzip contentEncoding without gzip header`);
  }
  const text = isGzip
    ? await new Response(
        new Blob([buffer]).stream().pipeThrough(new DecompressionStream("gzip")),
      ).text()
    : await new Response(buffer).text();
  if (key.endsWith(".json")) {
    JSON.parse(text);
  } else if (key.endsWith(".ndjson")) {
    for (const line of text.split("\n")) {
      if (line !== "") JSON.parse(line);
    }
  } else {
    throw new Error(`Unexpected R2 archive object extension for ${key}`);
  }
  return text;
}

export function createBenchmarkWorker(
  baseWriter: typeof candidateWriter,
  baseArchiveDay: typeof candidateArchiveDay,
): ExportedHandler<BenchEnv> {
  async function apply(env: BenchEnv, { side, store, apiSellable, input }: ApplyRequest) {
    const db = dbOf(env, side);
    const statements: RecordedStatement[] = [];
    const alerts: unknown[] = [];
    const writer = side === "candidate" ? candidateWriter : baseWriter;
    const baseAdapter = ADAPTERS[store];
    const adapter: StoreAdapter =
      apiSellable === undefined ? baseAdapter : { ...baseAdapter, apiSellable };
    const sideEnv: WorkerEnv = {
      ...env,
      DB: recordingDb(db, statements),
      DATA: dataOf(env, side),
      PRICE_ALERT_QUEUE: recordingQueue(env.PRICE_ALERT_QUEUE, alerts),
    };
    const result = await writer(sideEnv, adapter, input);
    return { result, statements, alerts };
  }

  async function read(
    env: BenchEnv,
    ctx: ExecutionContext,
    { side, now, key, products, archive }: ReadRequest,
  ) {
    const DB = dbOf(env, side);
    const DATA = dataOf(env, side);
    Date.now = () => now;
    const principal = await new KeyResolver(d1KeyLoader(DB), () => now).authenticate(
      new Request("https://local.test/", { headers: { Authorization: `Bearer ${key}` } }),
      "test",
    );
    const sideEnv: WorkerEnv = { ...env, DB, DATA, BUILD_COMMIT: side };
    const out: Record<string, unknown> = {};
    const call = async (
      name: string,
      handler: (c: RouteContext) => Promise<Response>,
      path: string,
      params: Record<string, string>,
    ) => {
      const url = new URL(`https://local.test/${side}${path}`);
      const request = new Request(url);
      try {
        const response = await handler({
          request,
          url,
          params,
          ctx,
          db: DB,
          env: sideEnv,
          principal,
          requestId: name,
        });
        out[name] = [response.status, (await response.text()).replaceAll(`/${side}/`, "/")];
      } catch (error) {
        out[name] = String(error);
      }
    };
    for (const { store, productId, region } of products) {
      const params = { store, productId };
      const item = [store, productId, region].join("/");
      await call(`price ${item}`, priceHandlers.product, `/p?region=${region}`, params);
      await call(`history ${item}`, priceHandlers.history, `/h?region=${region}`, params);
      await call(`lows ${item}`, productHistoricalLows, `/l?region=${region}`, params);
    }
    for (const sort of ["discount", "price", "recent"]) {
      for (const store of ["", "&store=psn", "&store=steam", "&store=fanatical"]) {
        const query = `limit=100&sort=${sort}${store}${sort === "price" ? "&currency=USD" : ""}`;
        out[`deals ${sort}${store}`] = await listDeals(
          { DB },
          new URL(`https://local.test/d?${query}`),
          now,
        ).then((body) => JSON.stringify(body), String);
      }
    }
    const usage = { d1_rows_read: 0 };
    const exported: unknown[] = [];
    for await (const row of priceRows(DB, now, usage)) exported.push(row);
    out.export = exported;
    if (archive) {
      const runArchive = side === "base" ? baseArchiveDay : candidateArchiveDay;
      for (const store of new Set(products.map((p) => p.store))) {
        await runArchive(sideEnv, store, archive);
      }
    }
    const objects: [string, string][] = [];
    let cursor: string | undefined;
    do {
      const page = await DATA.list({ cursor });
      for (const { key: objectKey } of page.objects) {
        const object = await DATA.get(objectKey);
        if (object === null) throw new Error(`Missing R2 object ${objectKey}`);
        objects.push([objectKey, await readStoredObject(objectKey, object)]);
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    out.objects = objects;
    return out;
  }

  return {
    async fetch(request: Request, env: BenchEnv, ctx: ExecutionContext): Promise<Response> {
      const sink = { async send() {}, async sendBatch() {} } as unknown as Queue;
      env = {
        ...env,
        PRICE_ALERT_QUEUE: sink,
        REFRESH_QUEUE: sink,
        STEAM_NEWS_QUEUE: sink,
      } as BenchEnv;
      if (new URL(request.url).pathname === "/sentinel") return fetch("https://sentinel.invalid/");
      const body = (await request.json()) as BenchRequest;
      return Response.json(await (body.kind === "apply" ? apply(env, body) : read(env, ctx, body)));
    },
  };
}
