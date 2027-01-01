import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { runScheduled } from "../src/index";
import { ADAPTERS, DAY_MS, utcDay } from "../src/prices/engine";
import type {
  PriceArchiveMessage,
  PriceCanaryMessage,
  PriceListingMessage,
  PriceSeedMessage,
} from "../src/prices/types";
import { migrate } from "./helpers";

const at = Date.parse("2026-12-03T20:07:00Z");
const freshnessKey = "store-health/price-freshness-v2.json";
type PriceWork = PriceArchiveMessage | PriceCanaryMessage | PriceSeedMessage | PriceListingMessage;

beforeAll(async () => {
  await migrate();
  // Open just EA so both regional sweeps are due alongside the cold-start work.
  await env.DB.prepare(
    "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('ea', ?1, ?1)",
  )
    .bind(at - DAY_MS)
    .run();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function expectDueWork(sent: PriceWork[]) {
  const actual = sent.map((body) => {
    const key = `${body.kind}:${body.store}`;
    if (body.kind === "price.archive") return `${key}:${body.day}`;
    if (body.kind === "price.listing") return `${key}:${body.sweep}:${body.region}`;
    return key;
  });
  const expected = Object.values(ADAPTERS).flatMap(({ store, mode, fetchStep, canary }) => {
    const work = Array.from(
      { length: 7 },
      (_, i) => `price.archive:${store}:${utcDay(at - (i + 1) * DAY_MS)}`,
    );
    if (mode === "batch") work.push(`price.seed:${store}`);
    if (fetchStep === "direct" && canary) work.push(`price.canary:${store}`);
    return work;
  });
  for (const { code } of ADAPTERS.ea.regions) {
    expected.push(`price.listing:ea:full:${code}`, `price.listing:ea:hot:${code}`);
  }
  expect(expected.length).toBeGreaterThan(0);
  expect(actual).toHaveLength(expected.length);
  expect(new Set(actual).size).toBe(actual.length);
  expect(actual.sort()).toEqual(expected.sort());
}

it.each([
  ["resolved", null],
  ["just-in-time", null],
  ["rejected", "d1_error"],
  ["pending", "timeout"],
  ["late", "timeout"],
] as const)("queues all due price work once with a %s snapshot read", async (mode, errorClass) => {
  await env.DB.prepare("DELETE FROM job_lease").run();
  await env.DATA.delete(freshnessKey);
  const sent: PriceWork[] = [];
  const send = async (body: PriceWork) => {
    if (body.kind.startsWith("price.")) sent.push(body);
  };
  const queue = {
    send,
    async sendBatch(batch: MessageSendRequest<PriceWork>[]) {
      for (const { body } of batch) await send(body);
    },
  } as unknown as Queue;

  const release = Promise.withResolvers<void>();
  const read = vi.fn(async (statement: D1PreparedStatement) => {
    if (mode === "rejected") throw new Error("D1_ERROR: synthetic snapshot failure");
    if (mode !== "resolved") await release.promise;
    return statement.all();
  });
  const prepare = env.DB.prepare.bind(env.DB);
  vi.spyOn(env.DB, "prepare").mockImplementation((sql) => {
    const statement = prepare(sql);
    if (!sql.includes("AS earliest_success_at")) return statement;
    return {
      bind: (...args: unknown[]) => ({ all: () => read(statement.bind(...args)) }),
    } as unknown as D1PreparedStatement;
  });
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const run = runScheduled({ ...env, REFRESH_QUEUE: queue }, at);
  if (errorClass === null) {
    if (mode === "just-in-time") {
      await vi.advanceTimersByTimeAsync(4_999);
      release.resolve();
    }
    await run;
  } else {
    const failed = expect(run).rejects.toThrow(/^scheduled jobs failed: price_freshness$/);
    if (errorClass === "timeout") await vi.advanceTimersByTimeAsync(5_000);
    await failed;
  }
  expect(read).toHaveBeenCalledOnce();
  const summary = log.mock.calls.find(([entry]) => entry?.event === "cron_summary")?.[0];
  expect(summary?.jobs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "prices", outcome: "fulfilled" }),
      expect.objectContaining({
        name: "price_freshness",
        ...(errorClass === null
          ? { outcome: "fulfilled" }
          : { outcome: "rejected", error_class: errorClass }),
      }),
    ]),
  );
  expectDueWork(sent);
  if (mode === "late") {
    release.resolve();
    await read.mock.results[0].value;
    await vi.advanceTimersByTimeAsync(0);
    expectDueWork(sent);
  }
  const cached = await env.DATA.get(freshnessKey);
  if (errorClass === null) expect(await cached?.json()).toMatchObject({ at });
  else expect(cached).toBeNull();
});
