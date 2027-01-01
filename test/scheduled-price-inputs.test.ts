import { env } from "cloudflare:workers";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { runScheduled } from "../src/index";
import { cachedPriceHealth, writePriceFreshness } from "../src/prices/overview";
import { observeSaleWindows } from "../src/prices/observed-sale";
import { runScheduler } from "../src/prices/scheduler";
import { migrate } from "./helpers";

vi.mock("../src/prices/scheduler", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/prices/scheduler")>()),
  runScheduler: vi.fn(async () => []),
}));
vi.mock("../src/catalog/mapstatus", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/catalog/mapstatus")>()),
  snapshotMappingStatus: vi.fn(async () => ({})),
}));

vi.mock("../src/prices/observed-sale", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/prices/observed-sale")>();
  return { ...actual, observeSaleWindows: vi.fn(actual.observeSaleWindows) };
});

beforeAll(migrate);

const at = Date.parse("2026-12-03T20:07:00Z");
const freshnessKey = "store-health/price-freshness-v2.json";

function replaceBindingMethod<T extends object, K extends keyof T>(
  binding: T,
  method: K,
  replace: T[K],
): T {
  return new Proxy(binding, {
    get(target, key) {
      if (key === method) return replace;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

it.each(["write hangs", "write fails", "read hangs", "read fails"] as const)(
  "lets the scheduler proceed when the freshness %s",
  async (fault) => {
    vi.mocked(runScheduler).mockClear();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());
    const write = vi.fn(async () => {
      if (fault === "write fails") throw new Error("R2 operation failed");
      return new Promise<never>(() => {});
    });
    const data = replaceBindingMethod(env.DATA, "put", ((key, ...args) =>
      key === freshnessKey && fault.startsWith("write")
        ? write()
        : (env.DATA.put as (...args: unknown[]) => ReturnType<R2Bucket["put"]>)(
            key,
            ...args,
          )) as R2Bucket["put"]);
    const db = replaceBindingMethod(env.DB, "prepare", (sql) => {
      if (!fault.startsWith("read") || !sql.includes("AS earliest_success_at")) {
        return env.DB.prepare(sql);
      }
      return {
        bind: () => ({
          all: async () => {
            if (fault === "read fails") throw new Error("D1_ERROR: synthetic snapshot failure");
            return new Promise<never>(() => {});
          },
        }),
      } as unknown as D1PreparedStatement;
    });

    const result = runScheduled({ ...env, DB: db, DATA: data }, at).catch(
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(runScheduler).toHaveBeenCalledOnce(), { timeout: 6_000 });
    expect(vi.mocked(runScheduler).mock.calls[0]?.[2]).toEqual(
      fault.startsWith("write") ? expect.objectContaining({ at, stores: expect.any(Array) }) : null,
    );
    expect(await result).toEqual(
      expect.objectContaining({ message: "scheduled jobs failed: price_freshness" }),
    );
    if (fault.startsWith("read")) {
      expect(warn).toHaveBeenCalledWith({
        event: "price_schedule_input_unavailable",
        input: "price_freshness",
        error_class: fault === "read hangs" ? "timeout" : "d1_error",
      });
    }
  },
  15_000,
);

it("runs prices when the sale-window observation has not finished", async ({ onTestFinished }) => {
  const sale = Promise.withResolvers<Awaited<ReturnType<typeof observeSaleWindows>>>();
  vi.mocked(observeSaleWindows).mockReturnValueOnce(sale.promise);
  vi.mocked(runScheduler).mockClear();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  onTestFinished(() => warn.mockRestore());
  const run = runScheduled({ ...env }, at);
  try {
    await vi.waitFor(() => expect(runScheduler).toHaveBeenCalledOnce(), { timeout: 6_000 });
    expect(warn).toHaveBeenCalledWith({
      event: "price_schedule_input_unavailable",
      input: "sale_windows",
      error_class: "timeout",
    });
  } finally {
    sale.resolve({ sampled: 0, opened: [], closed: [], d1_rows_read: 0, d1_rows_written: 0 });
    await run;
  }
});

it.each([
  { case: "older observation", offset: 0, committedAt: at + 2, delayedAt: at + 1, writes: 0 },
  { case: "newer observation", offset: 0, committedAt: at + 1, delayedAt: at + 2, writes: 1 },
  { case: "same observation time", offset: 0, committedAt: at + 1, delayedAt: at + 1, writes: 0 },
  { case: "legacy snapshot", offset: 0, committedAt: undefined, delayedAt: at + 1, writes: 1 },
  { case: "older tick", offset: 3_600_000, committedAt: at + 1, delayedAt: at + 2, writes: 0 },
])(
  "orders competing freshness writes ($case)",
  async ({ offset, committedAt, delayedAt, writes }) => {
    await env.DATA.delete(freshnessKey);
    onTestFinished(() => env.DATA.delete(freshnessKey));
    const delayed = { at, observedAt: delayedAt, stores: ["ea"] };
    const committed = { at: at + offset, observedAt: committedAt, stores: ["steam"] };
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const data = replaceBindingMethod(env.DATA, "put", (async (...args) => {
      started.resolve();
      await release.promise;
      return (env.DATA.put as (...args: unknown[]) => ReturnType<R2Bucket["put"]>)(...args);
    }) as R2Bucket["put"]);
    const late = writePriceFreshness(data, delayed);
    await started.promise;
    try {
      await writePriceFreshness(env.DATA, committed);
    } finally {
      release.resolve();
      await late;
    }
    expect(await late).toEqual({ r2_gets: 2, r2_puts: writes });
    expect(await (await env.DATA.get(freshnessKey))?.json()).toEqual(writes ? delayed : committed);
  },
);

it("uses the legacy snapshot during rollout and ignores its later writes once the new key exists", async ({
  onTestFinished,
}) => {
  const legacy = "store-health/price-freshness.json";
  await env.DATA.delete(freshnessKey);
  onTestFinished(async () => {
    await env.DATA.delete([legacy, freshnessKey]);
  });
  await env.DATA.put(legacy, JSON.stringify({ at, stores: ["ea"] }));
  expect((await cachedPriceHealth(env, at)).ea.price_freshness).toBe("fresh");
  const next = at + 3_600_000;
  await writePriceFreshness(env.DATA, { at: next, stores: ["steam"] });
  await env.DATA.put(legacy, JSON.stringify({ at, stores: ["ea"] }));
  expect((await cachedPriceHealth(env, next)).steam.price_freshness).toBe("fresh");
});

it("finishes the hourly summary even when the sale-window observation never resolves", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const window = Promise.withResolvers<Awaited<ReturnType<typeof observeSaleWindows>>>();
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  onTestFinished(() => log.mockRestore());
  vi.mocked(observeSaleWindows).mockReturnValueOnce(window.promise);
  const wrote = Promise.withResolvers<void>();
  const put = env.DATA.put.bind(env.DATA) as (...args: unknown[]) => ReturnType<R2Bucket["put"]>;
  const data = replaceBindingMethod(env.DATA, "put", (async (...args) => {
    try {
      return await put(...args);
    } finally {
      if (args[0] === freshnessKey) wrote.resolve();
    }
  }) as R2Bucket["put"]);
  await env.DATA.delete(freshnessKey);
  const run = runScheduled({ ...env, DATA: data }, at).catch((error: unknown) => error);
  let done = false;
  void run.then(() => {
    done = true;
  });
  try {
    await wrote.promise;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(done).toBe(true);
    expect(await run).toEqual(
      expect.objectContaining({ message: "scheduled jobs failed: sale_windows, mapping_status" }),
    );
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "cron_summary",
        jobs: expect.arrayContaining([
          expect.objectContaining({ name: "prices", outcome: "fulfilled" }),
          expect.objectContaining({ name: "sale_windows", error_class: "timeout" }),
          expect.objectContaining({ name: "mapping_status", error_class: "timeout" }),
        ]),
      }),
    );
  } finally {
    window.resolve({ sampled: 0, opened: [], closed: [], d1_rows_read: 0, d1_rows_written: 0 });
    await run;
    await env.DATA.delete(freshnessKey);
  }
});

it("does not write over a current snapshot whose body cannot be read", async ({
  onTestFinished,
}) => {
  await env.DATA.delete(freshnessKey);
  onTestFinished(() => env.DATA.delete(freshnessKey));
  const newer = { at: at + 3_600_000, stores: ["steam"] };
  await writePriceFreshness(env.DATA, newer);
  const current = (await env.DATA.get(freshnessKey))!;
  const unreadable = replaceBindingMethod(current, "json", async () => {
    throw new Error("R2 read failed after headers");
  });
  const data = replaceBindingMethod(env.DATA, "get", (async () => unreadable) as R2Bucket["get"]);
  await expect(writePriceFreshness(data, { at, stores: ["ea"] })).rejects.toThrow(
    "R2 read failed after headers",
  );
  expect(await (await env.DATA.get(freshnessKey))?.json()).toEqual(newer);
});
