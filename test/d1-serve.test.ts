import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { D1_SERVE_SAMPLE_RATE, observeD1Serves, sampleD1Serve } from "../src/d1-serve";
import type { D1Reader } from "../src/env";
import worker from "../src/index";
import { BASE, createAccount, migrate } from "./helpers";

beforeAll(migrate);
afterEach(() => vi.restoreAllMocks());

const meta = (primary: boolean | undefined, region = "ENAM") => ({
  duration: 0,
  size_after: 0,
  rows_read: 0,
  rows_written: 0,
  last_row_id: 0,
  changed_db: false,
  changes: 0,
  served_by_primary: primary,
  served_by_region: region,
  served_by_colo: "IAD",
});

function fakeReader(
  servedBy: (boolean | undefined)[],
  rows: Record<string, unknown>[] = [{ id: "a", n: 1 }],
) {
  const batches: unknown[][] = [];
  let calls = 0;
  const statement = (): D1PreparedStatement => {
    const self = {
      bind: () => self,
      all: async () => ({ success: true, results: rows, meta: meta(servedBy[calls++]) }),
      run: async () => ({ success: true, results: [], meta: meta(servedBy[calls++]) }),
      first: async () => {
        throw new Error("first() must run as all() to carry meta");
      },
      raw: async () => rows.map((row) => Object.values(row)),
    };
    return self as unknown as D1PreparedStatement;
  };
  const reader: D1Reader = {
    prepare: () => statement(),
    batch: async (statements) => {
      batches.push(statements);
      return statements.map(() => ({
        success: true,
        results: rows,
        meta: meta(servedBy[calls++]),
      })) as never;
    },
  };
  return { reader, batches };
}

describe("D1 serve observer", () => {
  it("samples at most one request in a hundred", () => {
    expect(D1_SERVE_SAMPLE_RATE).toBeLessThanOrEqual(1 / 100);
    expect(sampleD1Serve(() => 0)).toBe(true);
    expect(sampleD1Serve(() => 0.01)).toBe(false);
    expect(sampleD1Serve(() => 0.99)).toBe(false);
  });

  it("reports nothing before a query reports where it was served", async () => {
    const { reader } = fakeReader([undefined]);
    const observer = observeD1Serves(reader);
    expect(observer.summary()).toBeNull();
    await observer.db.prepare("SELECT 1").all();
    expect(observer.summary()).toBeNull();
  });

  it("keeps the first serving location and counts replica round trips from all, first, run and batch", async () => {
    const { reader, batches } = fakeReader([false, true, false, false, undefined, true]);
    const { db, summary } = observeD1Serves(reader);
    await db.prepare("SELECT 1").bind(1).all();
    await db.prepare("SELECT 1").bind(1).first();
    await db.prepare("UPDATE t SET x = 1").run();
    const statements = [
      db.prepare("SELECT 1").bind(1),
      db.prepare("SELECT 2"),
      db.prepare("SELECT 3"),
    ];
    const results = await db.batch(statements);
    expect(results.map(({ meta }) => meta.served_by_primary)).toStrictEqual([
      false,
      undefined,
      true,
    ]);
    expect(summary()).toEqual({
      reads: 4,
      replicaReads: 3,
      primary: false,
      region: "ENAM",
      colo: "IAD",
    });
    expect(batches).toHaveLength(1);
    for (const statement of batches[0] as { target?: unknown }[])
      expect(statement.target).toBeUndefined();
  });

  it("answers first() as D1 does: a row, a column, null, or an error for a missing column", async () => {
    const row = observeD1Serves(fakeReader([true]).reader);
    expect(await row.db.prepare("SELECT 1").first()).toEqual({ id: "a", n: 1 });
    expect(
      await observeD1Serves(fakeReader([true]).reader)
        .db.prepare("SELECT 1")
        .first("n"),
    ).toBe(1);
    expect(
      await observeD1Serves(fakeReader([true], []).reader)
        .db.prepare("SELECT 1")
        .first("n"),
    ).toBeNull();
    await expect(
      observeD1Serves(fakeReader([true]).reader)
        .db.prepare("SELECT 1")
        .first("missing"),
    ).rejects.toThrow("No such column");
  });
});

describe("keyed read logging", () => {
  const request = async (path: string, key: string) =>
    worker.fetch(
      new Request(`${BASE}${path}`, { headers: { Authorization: `Bearer ${key}` } }),
      env,
      createExecutionContext(),
    );
  const serveLogs = (log: { mock: { calls: unknown[][] } }): Record<string, unknown>[] =>
    log.mock.calls
      .map(([line]) => line as Record<string, unknown>)
      .filter((line) => line?.event === "d1_serve");

  it("logs where D1 served a sampled replica read, without request identifiers", async () => {
    const { key } = await createAccount();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect((await request("/v1/prices/steam?region=us", key)).status).toBe(200);
    const [line, ...rest] = serveLogs(log);
    expect(rest).toEqual([]);
    expect(line).toMatchObject({
      event: "d1_serve",
      route: "/v1/prices/:store",
      status: 200,
      served_by_primary: true,
      replica_reads: 0,
    });
    expect(line.reads as number).toBeGreaterThan(0);
    expect(Number.isFinite(line.handler_ms)).toBe(true);
    expect(JSON.stringify(line)).not.toContain(key);
    expect(Object.keys(line).sort()).toEqual([
      "build",
      "colo",
      "event",
      "handler_ms",
      "reads",
      "replica_reads",
      "route",
      "served_by_colo",
      "served_by_primary",
      "served_by_region",
      "status",
    ]);
  });

  it("logs nothing for an unsampled request, a non-replica route or a request without D1 reads", async () => {
    const { key } = await createAccount();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    expect((await request("/v1/prices/steam?region=us", key)).status).toBe(200);
    random.mockReturnValue(0);
    expect((await request("/v1/account", key)).status).toBe(200);
    expect((await request("/v1/prices/steam?region=invalid", key)).status).toBe(400);
    expect(serveLogs(log)).toEqual([]);
  });

  it("adds no D1 statement beyond what the unsampled request runs", async () => {
    const { key } = await createAccount();
    const count = async (sample: number) => {
      vi.spyOn(Math, "random").mockReturnValue(sample);
      const sqls: string[] = [];
      const wrap = (db: D1Database | D1DatabaseSession): D1Database =>
        new Proxy(db, {
          get(target, prop, receiver) {
            if (prop === "prepare")
              return (sql: string) => (sqls.push(sql), (target as D1Database).prepare(sql));
            if (prop === "withSession")
              return (c: string) => wrap((target as D1Database).withSession(c));
            if (prop === "batch") return (target as D1Database).batch.bind(target);
            return Reflect.get(target, prop, receiver);
          },
        }) as D1Database;
      await worker.fetch(
        new Request(`${BASE}/v1/prices/steam?region=us`, {
          headers: { Authorization: `Bearer ${key}` },
        }),
        { ...env, DB: wrap(env.DB) },
        createExecutionContext(),
      );
      return sqls;
    };
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await count(0)).toEqual(await count(0.5));
  });
});
