import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { importIgdbGames } from "../../../src/catalog/repository";
import { DAY_MS, HOUR_MS } from "../../../src/prices/engine";
import { recordBlock } from "../../../src/prices/health";
import { wakeListingDispatch } from "../../../src/prices/listing-dispatch";
import type { PriceDetailMessage } from "../../../src/prices/types";
import * as detailBudget from "../../../src/stores/psn/detail-budget";
import { SimulatedPsn } from "./simulated-queue";

const midnight = Date.parse("2026-12-03T00:00:00Z");
const noon = midnight - 12 * HOUR_MS;

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await SimulatedPsn.reset();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("PSN daily cap on product reads", () => {
  it("serves a new sale before an older member recheck only under a cap", async () => {
    for (const cap of [undefined, 1]) {
      await SimulatedPsn.reset();
      const products = { us: 1 };
      const psn = new SimulatedPsn(noon, products, cap);
      psn.startSweep();
      await psn.runUntil(noon + HOUR_MS);
      const member = psn.reads[0].key;
      psn.startSweep();
      await psn.runUntil(noon + HOUR_MS + 1000);
      products.us = 2;
      psn.usSaleIndex = 1;
      psn.startSweep();
      await psn.runUntil(midnight + HOUR_MS);
      if (cap === undefined) {
        expect(psn.reads[1].key).toBe(member);
        expect(psn.reads.some(({ key }) => key !== member)).toBe(true);
      } else {
        expect(psn.reads).toHaveLength(2);
        expect(psn.reads[1].key).not.toBe(member);
        await psn.runUntil(midnight + DAY_MS + HOUR_MS);
        expect(psn.reads[2].key).toBe(member);
      }
    }
  });

  it("reads every product on the first day when no cap is set", async () => {
    const psn = new SimulatedPsn(noon, { gb: 60, us: 90 }, undefined);
    psn.startSweep();
    await psn.runUntil(midnight - 1);
    expect(await psn.report()).toMatchObject({ storeReads: 150, distinctRead: 150, waiting: 0 });
    const { results } = await env.DB.prepare(
      "SELECT name FROM listing_dispatch WHERE name GLOB 'psn-read:*' OR name GLOB 'psn-budget:*'",
    ).all();
    expect(results).toEqual([]);
  });

  it("stops at the cap, shares it between regions and finishes the rest after midnight", async () => {
    const psn = new SimulatedPsn(noon, { de: 90, gb: 90, us: 90 }, 100);
    psn.startSweep();
    await psn.runUntil(midnight - 1);
    const first = await psn.report();
    expect(first).toMatchObject({ storeReads: 100, waiting: 170, missed: 0 });
    const { de, gb, us } = first.days["2026-12-02"];
    expect(Math.max(de, gb, us) - Math.min(de, gb, us)).toBeLessThanOrEqual(24);

    await psn.runUntil(midnight + 2 * DAY_MS);
    expect(await psn.report()).toMatchObject({
      storeReads: 270,
      distinctRead: 270,
      duplicateReads: 0,
      waiting: 0,
      missed: 0,
      maxReadsInADay: 100,
    });
  });

  it("gives the share a small region does not need to the others", async () => {
    const psn = new SimulatedPsn(noon, { gb: 10, us: 200 }, 100);
    psn.startSweep();
    await psn.runUntil(midnight - 1);
    expect((await psn.report()).days["2026-12-02"]).toEqual({ total: 100, gb: 10, us: 90 });
  });

  it("asks once for a product that several sweeps want while it waits", async () => {
    const psn = new SimulatedPsn(noon, { us: 120 }, 50);
    for (let day = 0; day < 4; day += 1) {
      psn.startSweep();
      await psn.runUntil(noon + (day + 1) * DAY_MS - 1);
    }
    await psn.runUntil(noon + 7 * DAY_MS);
    const report = await psn.report();
    expect(report).toMatchObject({ duplicateReads: 0, waiting: 0, missed: 0, maxReadsInADay: 50 });
    expect(report.storeReads).toBeLessThanOrEqual(120 * 4);
  });

  it("does not read again for a message or listing that is delivered twice", async () => {
    const psn = new SimulatedPsn(noon, { us: 60 }, 200);
    psn.faults = { duplicate: 1 };
    psn.startSweep();
    await psn.runUntil(midnight - 1);
    expect(await psn.report()).toMatchObject({ storeReads: 60, distinctRead: 60, missed: 0 });
  });

  it("pays for each read it repeats after a failure", async () => {
    const psn = new SimulatedPsn(noon, { gb: 60, us: 60 }, 50, 7);
    psn.faults = { lostRead: 0.2, sendError: 0.3, duplicate: 0.2 };
    psn.startSweep();
    await psn.runUntil(midnight + 8 * DAY_MS);
    const report = await psn.report();
    expect(report.lostReads).toBeGreaterThan(0);
    expect(report.maxReadsInADay).toBeLessThanOrEqual(50);
    expect(report).toMatchObject({ distinctRead: 120, waiting: 0, missed: 0, droppedByQueue: 0 });
  });

  it("counts a read sent before midnight against the day it happens", async () => {
    const psn = new SimulatedPsn(midnight - 90_000, { us: 60 }, 24);
    psn.startSweep();
    await psn.runUntil(midnight - 60_000);
    const held: PriceDetailMessage[] = [];
    const accept = psn.env.REFRESH_QUEUE.sendBatch.bind(psn.env.REFRESH_QUEUE);
    psn.env.REFRESH_QUEUE.sendBatch = async (batch) => {
      const bodies = [...batch].map(({ body }) => body as PriceDetailMessage);
      if (psn.now >= midnight) return accept(batch);
      held.push(...bodies);
      return undefined as never;
    };
    await psn.runUntil(midnight - 1);
    expect(held.filter(({ kind }) => kind === "price.detail")).toHaveLength(24);
    for (const body of held) psn.deliver(body, midnight + 5_000);
    await psn.runUntil(midnight + DAY_MS - 1);
    const report = await psn.report();
    expect(report.days).toEqual({ "2026-12-03": { total: 24, us: 24 } });
    expect(report).toMatchObject({ waiting: 36, missed: 0, duplicateReads: 0 });
  });

  it("stays within the cap when a message arrives again while its first read is running", async () => {
    const psn = new SimulatedPsn(noon, { us: 24 }, 24);
    const accept = psn.env.REFRESH_QUEUE.sendBatch.bind(psn.env.REFRESH_QUEUE);
    psn.env.REFRESH_QUEUE.sendBatch = async (batch) => {
      const messages = [...batch];
      return accept(messages.flatMap((message) => [message, message]));
    };
    psn.startSweep();
    await psn.runUntil(midnight - 1);
    expect((await psn.report()).storeReads).toBe(24);
    await psn.runUntil(midnight + DAY_MS);
    expect(await psn.report()).toMatchObject({ storeReads: 24, waiting: 0, missed: 0 });
  });

  it("keeps the reads that a block holds up and resumes them after the back-off", async () => {
    const psn = new SimulatedPsn(noon, { us: 60 }, 60);
    psn.refusals = 1;
    psn.startSweep();
    await psn.runUntil(midnight + DAY_MS);
    const report = await psn.report();
    expect(report).toMatchObject({ lostReads: 1, waiting: 0, duplicateReads: 0 });
    expect(report.distinctRead).toBeGreaterThanOrEqual(59);
    expect(report.maxReadsInADay).toBeLessThanOrEqual(60);
  });

  it("sends what is waiting once the cap is removed", async () => {
    const psn = new SimulatedPsn(noon, { gb: 40, us: 40 }, 30);
    psn.startSweep();
    await psn.runUntil(noon + 2 * HOUR_MS);
    psn.env.PSN_DETAIL_DAILY_CAP = undefined;
    await psn.runUntil(noon + 4 * HOUR_MS);
    expect(await psn.report()).toMatchObject({ storeReads: 80, distinctRead: 80, waiting: 0 });
  });

  it("defers a message that was queued before the cap was set", async () => {
    const psn = new SimulatedPsn(noon, { us: 30 }, undefined);
    const accept = psn.env.REFRESH_QUEUE.sendBatch.bind(psn.env.REFRESH_QUEUE);
    psn.env.REFRESH_QUEUE.sendBatch = async (batch) => {
      const sent = await accept(batch);
      psn.env.PSN_DETAIL_DAILY_CAP = "10";
      return sent;
    };
    psn.startSweep();
    await psn.runUntil(midnight - 1);
    expect(await psn.report()).toMatchObject({ storeReads: 10, waiting: 20, missed: 0 });
  });

  it("reads nothing and loses nothing while the setting is unreadable", async () => {
    const psn = new SimulatedPsn(noon, { us: 30 }, "4k");
    psn.startSweep();
    await psn.runUntil(noon + 2 * HOUR_MS);
    expect(await psn.report()).toMatchObject({ storeReads: 0, waiting: 30, missed: 0 });
    psn.env.PSN_DETAIL_DAILY_CAP = "30";
    await psn.runUntil(noon + 5 * HOUR_MS);
    expect(await psn.report()).toMatchObject({ storeReads: 30, waiting: 0 });
  });

  it("keeps finished reads while an older batch waits and removes them after", async () => {
    const psn = new SimulatedPsn(noon, { us: 60 }, 24);
    psn.startSweep();
    await psn.runUntil(midnight - 1);
    const kept = () =>
      env.DB.prepare(
        "SELECT count(*) AS n FROM listing_dispatch WHERE name GLOB 'psn-read:*'",
      ).first<number>("n");
    await wakeListingDispatch(psn.env, midnight + 5 * DAY_MS);
    expect(await kept()).toBe(24);
    await psn.runUntil(midnight + 3 * DAY_MS);
    await wakeListingDispatch(psn.env, midnight + 6 * DAY_MS);
    expect(await kept()).toBe(0);
  });

  it("holds a lowered or invalid cap immediately for already-dispatched same-day messages", async () => {
    for (const [nextCap, expectedReads, expectedWaiting] of [
      ["4k", 0, 30],
      ["0", 0, 30],
      ["1", 1, 29],
    ] as const) {
      await SimulatedPsn.reset();
      const psn = new SimulatedPsn(noon, { us: 30 }, 30);
      const accept = psn.env.REFRESH_QUEUE.sendBatch.bind(psn.env.REFRESH_QUEUE);
      psn.env.REFRESH_QUEUE.sendBatch = async (batch) => {
        const sent = await accept(batch);
        psn.env.PSN_DETAIL_DAILY_CAP = nextCap;
        return sent;
      };
      psn.startSweep();
      await psn.runUntil(midnight - 1);
      expect(await psn.report()).toMatchObject({
        storeReads: expectedReads,
        waiting: expectedWaiting,
        missed: 0,
      });
    }
  });

  it("does not exceed the new day cap when midnight passes during a read claim", async () => {
    const psn = new SimulatedPsn(midnight - 61_001, { us: 2 }, 1);
    let crossed = false;
    const run = psn.env.DB.batch.bind(psn.env.DB);
    vi.spyOn(psn.env.DB, "batch").mockImplementation(async (statements) => {
      const result = await run(statements);
      const last = result.at(-1)?.results[0];
      if (
        psn.now === midnight - 1 &&
        typeof last === "object" &&
        last !== null &&
        "covered" in last
      ) {
        psn.now = midnight;
        crossed = true;
      }
      return result;
    });
    psn.startSweep();
    await psn.runUntil(midnight + HOUR_MS);
    expect(crossed).toBe(true);
    expect((await psn.report()).days).toEqual({ "2026-12-03": { total: 1, us: 1 } });
  });

  it("charges the new day when midnight passes after the claim and before the product read", async () => {
    const psn = new SimulatedPsn(midnight - 61_001, { us: 2 }, 1);
    const claimPsnRead = detailBudget.claimPsnRead;
    let crossed = false;
    const spy = vi.spyOn(detailBudget, "claimPsnRead").mockImplementation(async (...args) => {
      const result = await claimPsnRead(...args);
      if (result.status === "read" && psn.now === midnight - 1) {
        psn.now = midnight;
        crossed = true;
      }
      return result;
    });
    try {
      psn.startSweep();
      await psn.runUntil(midnight + HOUR_MS);
      expect(crossed).toBe(true);
      expect(await psn.report()).toMatchObject({
        days: { "2026-12-03": { total: 1, us: 1 } },
        storeReads: 1,
        waiting: 1,
      });
      const { results } = await psn.env.DB.prepare(
        `SELECT name, payload ->> '$.total' AS total FROM listing_dispatch
         WHERE name GLOB 'psn-budget:*' ORDER BY name`,
      ).all();
      expect(results).toEqual([
        { name: "psn-budget:2026-12-02", total: 0 },
        { name: "psn-budget:2026-12-03", total: 1 },
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it("does not leak daily cap when sending a dispatched batch fails", async () => {
    const psn = new SimulatedPsn(noon, { us: 3 }, 3);
    const send = psn.env.REFRESH_QUEUE.sendBatch.bind(psn.env.REFRESH_QUEUE);
    psn.env.REFRESH_QUEUE.sendBatch = async () => {
      psn.env.REFRESH_QUEUE.sendBatch = send;
      throw new Error("queue down");
    };
    psn.startSweep();
    await psn.runUntil(noon + 2 * HOUR_MS);
    expect(await psn.report()).toMatchObject({ storeReads: 3, distinctRead: 3, waiting: 0 });
  });

  it("rotates regional ties across UTC days so later regions are not starved", async () => {
    const psn = new SimulatedPsn(noon, { de: 48, us: 48 }, 24);
    for (let day = 1; day <= 6; day += 1) {
      psn.startSweep();
      await psn.runUntil(noon + day * DAY_MS - 1);
    }
    const deReads = psn.reads.filter((read) => read.region === "de").length;
    const usReads = psn.reads.filter((read) => read.region === "us").length;
    expect(deReads).toBeGreaterThan(0);
    expect(usReads).toBeGreaterThan(0);
    expect((await psn.report()).maxReadsInADay).toBeLessThanOrEqual(24);
  });

  it("does not let a same-batch duplicate delivery take another product's slot", async () => {
    const psn = new SimulatedPsn(noon, { gb: 1, us: 1 }, 2);
    const send = psn.env.REFRESH_QUEUE.sendBatch.bind(psn.env.REFRESH_QUEUE);
    psn.env.REFRESH_QUEUE.sendBatch = (batch) => {
      psn.env.REFRESH_QUEUE.sendBatch = send;
      const messages = [...batch];
      return send([...messages, ...messages]);
    };
    psn.startSweep();
    await psn.runUntil(midnight - 1);
    expect(await psn.report()).toMatchObject({
      storeReads: 2,
      distinctRead: 2,
      duplicateReads: 0,
      waiting: 0,
    });
  });

  it("keeps a read that is deferred again before its sender hears that the send worked", async () => {
    const arrival = midnight + 35_000;
    const psn = new SimulatedPsn(midnight - 90_000, { us: 2 }, 1);
    psn.env.REFRESH_QUEUE.sendBatch = async (batch) => {
      for (const { body } of batch) psn.deliver(body, Math.max(arrival, psn.now));
      if (psn.now >= midnight && psn.now < arrival) await psn.runUntil(arrival);
      return undefined as never;
    };
    psn.startSweep();
    await psn.runUntil(midnight + 2 * DAY_MS);
    expect(await psn.report()).toMatchObject({
      storeReads: 2,
      distinctRead: 2,
      waiting: 0,
      missed: 0,
      maxReadsInADay: 1,
    });
  });

  it("holds the waiting reads through a block when the cap is removed during it", async () => {
    for (const cap of ["1", "0", "4k"]) {
      await SimulatedPsn.reset();
      const psn = new SimulatedPsn(noon, { us: 60 }, cap);
      psn.startSweep();
      await psn.runUntil(noon + 5 * 60_000);
      const before = await psn.report();
      await recordBlock(env.DB, "psn", "http_403", psn.now);
      psn.env.PSN_DETAIL_DAILY_CAP = "";
      await psn.runUntil(noon + 10 * 60_000);
      expect(await psn.report()).toMatchObject({ storeReads: before.storeReads, missed: 0 });
      await psn.runUntil(noon + 3 * HOUR_MS);
      expect(await psn.report()).toMatchObject({
        storeReads: 60,
        distinctRead: 60,
        waiting: 0,
        missed: 0,
      });
    }
  });

  it("still holds them when the block outlasts the cleanup of old records", async () => {
    const psn = new SimulatedPsn(noon, { us: 2 }, 2);
    psn.startSweep();
    await psn.runUntil(noon + HOUR_MS);
    psn.startSweep();
    await psn.runUntil(noon + HOUR_MS + 30_000);
    const reopens = midnight + 3 * DAY_MS;
    await recordBlock(env.DB, "psn", "http_403", psn.now);
    await env.DB.prepare("UPDATE store_health SET blocked_until = ?1").bind(reopens).run();
    psn.env.PSN_DETAIL_DAILY_CAP = undefined;
    await psn.runUntil(reopens - 1);
    expect(await psn.report()).toMatchObject({ storeReads: 2, waiting: 2, missed: 0 });
    await psn.runUntil(reopens + 2 * HOUR_MS);
    expect(await psn.report()).toMatchObject({ storeReads: 4, waiting: 0, missed: 0 });
  });

  it("holds a read already on its way when the cap is removed and the store blocks", async () => {
    const psn = new SimulatedPsn(noon, { us: 3 }, 3);
    const accept = psn.env.REFRESH_QUEUE.sendBatch.bind(psn.env.REFRESH_QUEUE);
    psn.env.REFRESH_QUEUE.sendBatch = async (batch) => {
      psn.env.REFRESH_QUEUE.sendBatch = accept;
      await accept(batch);
      psn.env.PSN_DETAIL_DAILY_CAP = undefined;
      await recordBlock(env.DB, "psn", "http_403", psn.now);
      return undefined as never;
    };
    psn.startSweep();
    await psn.runUntil(noon + 3 * HOUR_MS);
    expect(await psn.report()).toMatchObject({ storeReads: 3, waiting: 0, missed: 0 });
  });

  it("reads a product once when its message was queued twice before the cap was set", async () => {
    const psn = new SimulatedPsn(noon, { us: 2 }, undefined);
    const accept = psn.env.REFRESH_QUEUE.sendBatch.bind(psn.env.REFRESH_QUEUE);
    psn.env.REFRESH_QUEUE.sendBatch = async (batch) => {
      psn.env.REFRESH_QUEUE.sendBatch = accept;
      const [first, second] = [...batch].map(({ body }) => body);
      psn.deliver(first);
      psn.deliver(first, psn.now + 9_000);
      psn.deliver(second, psn.now + 18_000);
      psn.env.PSN_DETAIL_DAILY_CAP = "2";
      return undefined as never;
    };
    psn.startSweep();
    await psn.runUntil(midnight - 1);
    expect(await psn.report()).toMatchObject({
      storeReads: 2,
      distinctRead: 2,
      duplicateReads: 0,
      waiting: 0,
    });
  });

  it("does not hold reads through a block when no cap was ever set", async () => {
    const psn = new SimulatedPsn(noon, { us: 60 }, undefined);
    psn.startSweep();
    await psn.runUntil(noon + 1_000);
    await recordBlock(env.DB, "psn", "http_403", psn.now);
    await psn.runUntil(noon + 5 * 60_000);
    expect(await psn.report()).toMatchObject({ storeReads: 0, waiting: 0, missed: 60 });
  });
});

it("backfills unchanged priced products once through the daily cap", async () => {
  const psn = new SimulatedPsn(noon, { us: 5 }, 2);
  psn.conceptId = "8812345";
  const db = env.UNMIGRATED_DB;
  psn.env.DB = db;
  await applyD1Migrations(
    db,
    env.TEST_MIGRATIONS.filter((m) => !m.name.includes("psn_product_concepts")),
  );
  await db.batch(
    Array.from({ length: 5 }, (_, i) =>
      db
        .prepare(`
 INSERT INTO price_current(store,product_id,region,status,currency,initial_minor,final_minor,discount_percent,state_key,changed_at,source_route,fetch_step,api_sellable,source_ref,first_seen_at)
 VALUES ('psn',?,'us','priced','USD',5999,5999,0,'priced|USD|5999|5999|0|',1,'store_api','direct',1,'fixture',1)`)
        .bind("UP0000-PPSA00001_00-SIM" + String(i).padStart(13, "0")),
    ),
  );
  await applyD1Migrations(db, env.TEST_MIGRATIONS);
  await db
    .prepare(
      "INSERT INTO store_canary (store, streak_started_at,last_run_at,last_pass_at,runs,passes,enabled_at) VALUES ('psn',0,0,0,9,9,0)",
    )
    .run();
  await importIgdbGames(db, [
    {
      external_id: "76123",
      name: "Synthetic",
      metadata: { first_release_date: null, genres: [], platforms: ["PlayStation 5"] },
      external_ids: [{ provider: "psn", external_id: psn.conceptId }],
    },
  ]);
  psn.startSweep();
  await psn.runUntil(midnight - 1);
  expect(await psn.report()).toMatchObject({ storeReads: 2, waiting: 3 });
  await psn.runUntil(midnight + 2 * DAY_MS);
  psn.startSweep();
  await psn.runUntil(midnight + 3 * DAY_MS);
  expect(await psn.report()).toMatchObject({
    storeReads: 5,
    distinctRead: 5,
    maxReadsInADay: 2,
    waiting: 0,
  });
  expect(
    await db.prepare("SELECT count(*) AS n FROM game_external_ids WHERE psn_derived=1").first("n"),
  ).toBe(5);
});

it.each([
  ["concept", false],
  ["concept", true],
  ["title", false],
  ["title", true],
] as const)(
  "paces changed %s checks and stops after confirmation (interrupted=%s)",
  async (field, interrupted) => {
    const psn = new SimulatedPsn(noon, { us: 2 }, 1);
    psn.conceptId = "8800010";
    psn.startSweep();
    await psn.runUntil(midnight + 2 * DAY_MS);
    expect(await psn.report()).toMatchObject({ storeReads: 2, waiting: 0 });
    if (field === "concept") psn.conceptId = "8888888";
    else psn.title = "Replacement";
    if (interrupted) psn.faults = { lostRead: 1 };
    psn.startSweep();
    await psn.runUntil(midnight + 2 * DAY_MS + HOUR_MS);
    expect
      .soft(await psn.report())
      .toMatchObject({ storeReads: 3, lostReads: Number(interrupted) });
    psn.faults = {};
    psn.startSweep();
    await psn.runUntil(midnight + 4 * DAY_MS + HOUR_MS);
    psn.startSweep();
    await psn.runUntil(midnight + 6 * DAY_MS);
    expect(await psn.report()).toMatchObject({
      storeReads: 4 + Number(interrupted),
      waiting: 0,
      maxReadsInADay: 1,
    });
  },
);
