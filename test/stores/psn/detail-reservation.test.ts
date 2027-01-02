import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { DAY_MS } from "../../../src/prices/engine";
import {
  dispatchListings,
  LISTING_DISPATCH,
  wakeListingDispatch,
} from "../../../src/prices/listing-dispatch";
import type { PriceDetailMessage } from "../../../src/prices/types";
import { psnAdapter, PSN_ADAPTER_REGIONS } from "../../../src/stores/psn/adapter";
import * as detailBudget from "../../../src/stores/psn/detail-budget";
import {
  claimPsnRead,
  deferChargedPsnRead,
  finishPsnRead,
  PSN_RECOVERY_QUERY,
  recoverPsnRead,
  startPsnRead,
} from "../../../src/stores/psn/detail-budget";
import { SimulatedPsn } from "./simulated-queue";

const midnight = Date.parse("2026-12-03T00:00:00Z");
const noon = midnight - 12 * 60 * 60 * 1000;
const leaseMs = 60_000;
const us = PSN_ADAPTER_REGIONS.find(({ code }) => code === "us")!;

function detail(id: number): PriceDetailMessage {
  return {
    kind: "price.detail",
    store: "psn",
    region: us.code,
    sweepAt: noon - 1,
    entry: psnAdapter.detailRequest(`UP0000-PPSA00001_00-SIM${String(id).padStart(13, "0")}`, us),
  };
}

async function totals() {
  const { results } = await env.DB.prepare(
    `SELECT name, payload ->> '$.total' AS total, coalesce(payload ->> '$.regions.us', 0) AS us
     FROM listing_dispatch WHERE name GLOB 'psn-budget:*' ORDER BY name`,
  ).all();
  return results;
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM listing_dispatch"),
    env.DB.prepare("DELETE FROM price_check"),
  ]);
});

it("keeps the last slot for a pending sale when a routine message arrives late", async () => {
  const sale = detail(2);
  sale.entry.psnSale = true;
  await detailBudget.deferPsnRead(env.DB, sale, noon);
  expect(await claimPsnRead(env.DB, detail(1), () => noon, 1)).toEqual({ status: "deferred" });
  expect(await claimPsnRead(env.DB, sale, () => noon, 1)).toMatchObject({ status: "read" });
  expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 1, us: 1 }]);
});

async function dispatchSale() {
  const sale = detail(2);
  sale.entry.psnSale = true;
  await detailBudget.deferPsnRead(env.DB, sale, noon);
  const queued: PriceDetailMessage[] = [];
  await detailBudget.dispatchWithinCap(env.DB, noon, 1, async (messages) =>
    queued.push(...messages),
  );
  expect(queued).toHaveLength(1);
  return queued[0];
}

it("keeps the last slot for a dispatched sale ahead of an older routine delivery", async () => {
  const sale = await dispatchSale();
  expect(await claimPsnRead(env.DB, detail(1), () => noon + 1, 1)).toEqual({ status: "deferred" });
  expect(await claimPsnRead(env.DB, sale, () => noon + 2, 1)).toMatchObject({ status: "read" });
});

it("releases sale priority as soon as the dispatched read finishes", async () => {
  const sale = await dispatchSale();
  const claim = await claimPsnRead(env.DB, sale, () => noon + 1, 2);
  if (claim.status !== "read") throw new Error("expected sale read");
  await finishPsnRead(env.DB, sale.entry.key, claim.startedAt, claim.claimId);
  expect(await claimPsnRead(env.DB, detail(1), () => noon + 2, 2)).toMatchObject({
    status: "read",
  });
});

it("releases sale priority when a dispatched message expires", async () => {
  await dispatchSale();
  expect(await claimPsnRead(env.DB, detail(1), () => noon + leaseMs, 1)).toMatchObject({
    status: "read",
  });
});

it("defers a claim when midnight passes while D1 is reserving the read", async () => {
  let now = midnight - 1;
  const batch = env.DB.batch.bind(env.DB);
  const spy = vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
    const result = await batch(statements);
    now = midnight;
    return result;
  });
  const first = detail(1);
  try {
    expect(await claimPsnRead(env.DB, first, () => now, 1)).toEqual({ status: "deferred" });
  } finally {
    spy.mockRestore();
  }
  expect(await claimPsnRead(env.DB, first, () => now, 1)).toMatchObject({
    status: "read",
    startedAt: midnight,
  });
  expect(await claimPsnRead(env.DB, detail(2), () => now, 1)).toEqual({ status: "deferred" });
  expect((await totals()).filter(({ total }) => total !== 0)).toEqual([
    { name: "psn-budget:2026-12-03", total: 1, us: 1 },
  ]);
});

it("reclaims a reservation whose D1 result was lost before the read started", async () => {
  const batch = env.DB.batch.bind(env.DB);
  const spy = vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
    await batch(statements);
    throw new Error("reservation response lost");
  });
  const first = detail(1);
  try {
    await expect(claimPsnRead(env.DB, first, () => noon, 1)).rejects.toThrow(
      "reservation response lost",
    );
  } finally {
    spy.mockRestore();
  }

  expect(await claimPsnRead(env.DB, first, () => noon + leaseMs - 1, 1)).toEqual({
    status: "deferred",
  });
  const retry = await claimPsnRead(env.DB, first, () => noon + leaseMs, 1);
  expect(retry).toMatchObject({ status: "read", startedAt: noon + leaseMs });
  if (retry.status !== "read") throw new Error("retry did not acquire the read");
  await finishPsnRead(env.DB, first.entry.key, retry.startedAt, retry.claimId);
  expect(await claimPsnRead(env.DB, first, () => noon + leaseMs + 1, 1)).toEqual({
    status: "covered",
  });
  expect(await claimPsnRead(env.DB, detail(2), () => noon + leaseMs + 1, 1)).toEqual({
    status: "deferred",
  });
  expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 1, us: 1 }]);
});

it("retains the charge after a read may have been issued even if its lease expires", async () => {
  const first = detail(1);
  const claim = await claimPsnRead(env.DB, first, () => noon, 1);
  if (claim.status !== "read") throw new Error("expected a charged read");
  expect(await startPsnRead(env.DB, first.entry.key, claim)).toBe(true);
  expect(await recoverPsnRead(env.DB, first, noon + leaseMs)).toBe(false);

  expect(await claimPsnRead(env.DB, first, () => noon + leaseMs, 1)).toEqual({
    status: "deferred",
  });
  expect(await claimPsnRead(env.DB, detail(2), () => noon + leaseMs, 1)).toEqual({
    status: "deferred",
  });
  expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 1, us: 1 }]);
});

it.each([false, true])(
  "recovers an interrupted read authorization only when it did not commit (%s committed)",
  async (committed) => {
    const first = detail(1);
    const claim = await claimPsnRead(env.DB, first, () => noon, 1);
    if (claim.status !== "read") throw new Error("expected a charged read");
    const prototype: D1PreparedStatement = Object.getPrototypeOf(env.DB.prepare("SELECT 1"));
    const run = prototype.run;
    const spy = vi.spyOn(prototype, "run").mockImplementationOnce(async function (
      this: D1PreparedStatement,
    ) {
      if (committed) await run.call(this);
      throw new Error("authorization interrupted");
    });
    try {
      await expect(startPsnRead(env.DB, first.entry.key, claim)).rejects.toThrow(
        "authorization interrupted",
      );
    } finally {
      spy.mockRestore();
    }

    expect(await recoverPsnRead(env.DB, first, noon + leaseMs)).toBe(!committed);
    const used = committed ? 1 : 0;
    expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: used, us: used }]);
  },
);

it.each([false, true])(
  "recovers on original redelivery without isolate memory when queue acceptance is %s",
  async (accepted) => {
    await SimulatedPsn.reset();
    const psn = new SimulatedPsn(noon, { us: 2 }, 2);
    const unrelated = await claimPsnRead(env.DB, detail(2), () => noon, 2);
    if (unrelated.status !== "read") throw new Error("expected an unrelated charge");
    expect(await startPsnRead(env.DB, detail(2).entry.key, unrelated)).toBe(true);

    const charge = detailBudget.claimPsnRead;
    const claimSpy = vi
      .spyOn(detailBudget, "claimPsnRead")
      .mockImplementationOnce(async (...args) => {
        const claim = await charge(...args);
        if (claim.status !== "read") throw new Error("expected a charged read");
        psn.now = claim.claimUntil;
        return claim;
      });
    const batch = env.DB.batch.bind(env.DB);
    let remainingFailures = 2;
    let sendFailures = 0;
    const refundSpy = vi.spyOn(env.DB, "batch").mockImplementation(async (statements) => {
      if (statements.length === 4 && remainingFailures > 0) {
        remainingFailures -= 1;
        throw new Error("refund batch failed before commit");
      }
      return batch(statements);
    });
    const send = psn.env.REFRESH_QUEUE.send.bind(psn.env.REFRESH_QUEUE);
    const forwarded: unknown[] = [];
    psn.env.REFRESH_QUEUE.send = async (body, options) => {
      sendFailures += 1;
      if (accepted) {
        forwarded.push(body);
        await send(body, options);
      }
      throw new Error("refund enqueue result lost");
    };
    const first = detail(1);
    try {
      psn.deliver(first);
      await psn.runUntil(noon);
      expect(sendFailures).toBe(2);
      expect(remainingFailures).toBe(0);
      expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 2, us: 2 }]);
      psn.env.REFRESH_QUEUE.send = send;

      // The new binding reaches the same D1, but has no entry in the old isolate's WeakMap.
      psn.env.DB = {
        prepare: env.DB.prepare.bind(env.DB),
        batch: (statements) => env.DB.batch(statements),
      } as D1Database;
      await env.DB.prepare("UPDATE store_canary SET enabled_at = NULL WHERE store = 'psn'").run();
      psn.deliver({ ...first, sweepAt: first.sweepAt + 1 });
      await psn.runUntil(psn.now);
      expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 2, us: 2 }]);
      remainingFailures = 2;
      psn.deliver(first);
      await psn.runUntil(psn.now);
      expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 2, us: 2 }]);

      psn.deliver(first);
      await psn.runUntil(psn.now);
      expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 1, us: 1 }]);
      expect(await psn.deferred()).toEqual(new Set([first.entry.key]));
      expect(psn.reads).toHaveLength(0);

      await env.DB.prepare("UPDATE store_canary SET enabled_at = 0 WHERE store = 'psn'").run();
      const replacement = detail(3);
      psn.deliver(replacement);
      await psn.runUntil(psn.now);
      await env.DB.prepare("UPDATE store_canary SET enabled_at = NULL WHERE store = 'psn'").run();
      psn.deliver(first, psn.now + 300_000);
      for (const body of forwarded) psn.deliver(body, psn.now + 300_000);
      await psn.runUntil(psn.now + 600_000);
      expect(psn.reads).toMatchObject([{ key: replacement.entry.key, saved: true }]);
      expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 2, us: 2 }]);
      const receipt = await env.DB.prepare(
        "SELECT payload ->> ?1 AS region FROM listing_dispatch WHERE name = 'psn-budget:2026-12-02'",
      )
        .bind(`$.charges.${unrelated.claimId}`)
        .first("region");
      expect(receipt).toBe("us");
      const deferrals = await env.DB.prepare(
        "SELECT payload ->> '$.deferrals' AS count FROM listing_dispatch WHERE name = ?",
      )
        .bind(`psn-detail:${first.sweepAt}:deferred:${first.entry.key}`)
        .first("count");
      // Two automatic retries and one explicit duplicate defer while the gate is closed.
      // None of the stale refund messages can re-defer the settled receipt.
      expect(deferrals).toBe(3);
    } finally {
      refundSpy.mockRestore();
      claimSpy.mockRestore();
    }
  },
);

it.each([
  { failures: 1, immediateTotal: 0, immediateReceipts: 0 },
  { failures: 2, immediateTotal: 1, immediateReceipts: 1 },
  { failures: 3, immediateTotal: 1, immediateReceipts: 1 },
])("settles an expired unsent read after $failures pre-commit refund failure(s)", async (test) => {
  await SimulatedPsn.reset();
  const psn = new SimulatedPsn(noon, { us: 2 }, 1);
  const first = detail(1);
  const charge = detailBudget.claimPsnRead;
  const claimSpy = vi
    .spyOn(detailBudget, "claimPsnRead")
    .mockImplementationOnce(async (...args) => {
      const claim = await charge(...args);
      if (claim.status !== "read") throw new Error("expected a charged read");
      psn.now = claim.claimUntil;
      return claim;
    });
  const batch = env.DB.batch.bind(env.DB);
  let failures = 0;
  const refundSpy = vi.spyOn(env.DB, "batch").mockImplementation(async (statements) => {
    // The refund batch also releases the lease, opens the ledger and defers the detail.
    if (statements.length === 4 && failures < test.failures) {
      failures += 1;
      throw new Error("refund batch failed before commit");
    }
    return batch(statements);
  });
  const readLedger = () =>
    env.DB.prepare(
      `SELECT payload ->> '$.total' AS total, payload ->> '$.regions.us' AS us,
              (SELECT count(*) FROM json_each(payload, '$.charges')) AS receipts
       FROM listing_dispatch WHERE name = 'psn-budget:2026-12-02'`,
    ).first();
  try {
    psn.deliver(first);
    await psn.runUntil(noon);
    expect(psn.reads).toHaveLength(0);
    expect(await readLedger()).toEqual({
      total: test.immediateTotal,
      us: test.immediateTotal,
      receipts: test.immediateReceipts,
    });

    if (test.immediateTotal > 0) {
      // Advance past the queued refund retry delay once D1 recovers.
      await psn.runUntil(psn.now + 120_000);
    }
  } finally {
    refundSpy.mockRestore();
    claimSpy.mockRestore();
  }

  expect(psn.reads).toHaveLength(0);
  expect(await readLedger()).toEqual({ total: 0, us: 0, receipts: 0 });
  expect(failures).toBe(test.failures);
  expect(await psn.deferred()).toEqual(new Set([first.entry.key]));

  const second = detail(2);
  psn.deliver(second);
  await psn.runUntil(psn.now);
  expect(psn.reads).toMatchObject([{ key: second.entry.key, saved: true }]);
  expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 1, us: 1 }]);
});

it.each([
  { queueFailures: 1, expectedReads: 0 },
  { queueFailures: 2, expectedReads: 0 },
])(
  "recovers capacity after $queueFailures pre-acceptance refund enqueue failure(s)",
  async ({ queueFailures, expectedReads }) => {
    await SimulatedPsn.reset();
    const psn = new SimulatedPsn(noon, { us: 2 }, 1);
    const first = detail(1);
    const charge = detailBudget.claimPsnRead;
    const claimSpy = vi
      .spyOn(detailBudget, "claimPsnRead")
      .mockImplementationOnce(async (...args) => {
        const claim = await charge(...args);
        if (claim.status !== "read") throw new Error("expected a charged read");
        psn.now = claim.claimUntil;
        return claim;
      });
    const batch = env.DB.batch.bind(env.DB);
    let d1Failures = 0;
    const refundSpy = vi.spyOn(env.DB, "batch").mockImplementation(async (statements) => {
      if (statements.length === 4 && d1Failures < 2) {
        d1Failures += 1;
        throw new Error("refund batch failed before commit");
      }
      return batch(statements);
    });
    const send = psn.env.REFRESH_QUEUE.send.bind(psn.env.REFRESH_QUEUE);
    let sendFailures = 0;
    psn.env.REFRESH_QUEUE.send = async (body, options) => {
      if (sendFailures < queueFailures) {
        sendFailures += 1;
        throw new Error("queue send failed before acceptance");
      }
      return send(body, options);
    };
    const readLedger = () =>
      env.DB.prepare(
        `SELECT payload ->> '$.total' AS total, payload ->> '$.regions.us' AS us,
                (SELECT count(*) FROM json_each(payload, '$.charges')) AS receipts
         FROM listing_dispatch WHERE name = 'psn-budget:2026-12-02'`,
      ).first();
    try {
      psn.deliver(first);
      await psn.runUntil(noon);
      // Close PSN canary gate while services recover to verify capacity settles without reading.
      if (queueFailures >= 2) {
        await env.DB.prepare("UPDATE store_canary SET enabled_at = NULL WHERE store = 'psn'").run();
      }
      await psn.runUntil(psn.now + 300_000);
    } finally {
      refundSpy.mockRestore();
      claimSpy.mockRestore();
    }

    expect(psn.reads).toHaveLength(expectedReads);
    expect(await readLedger()).toEqual({ total: 0, us: 0, receipts: 0 });
    expect(sendFailures).toBe(queueFailures);
    expect(await psn.deferred()).toEqual(new Set([first.entry.key]));

    await env.DB.prepare("UPDATE store_canary SET enabled_at = 0 WHERE store = 'psn'").run();
    const second = detail(2);
    psn.deliver(second);
    await psn.runUntil(psn.now);
    expect(psn.reads).toMatchObject([{ key: second.entry.key, saved: true }]);
    expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 1, us: 1 }]);
  },
);

it.each([1, 2])(
  "restores capacity for product %i after losing the charge response at lease expiry",
  async (id) => {
    let now = noon;
    const first = detail(1);
    const prototype: D1PreparedStatement = Object.getPrototypeOf(env.DB.prepare("SELECT 1"));
    const run = prototype.run;
    const spy = vi.spyOn(prototype, "run").mockImplementationOnce(async function (
      this: D1PreparedStatement,
    ) {
      await run.call(this);
      expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 1, us: 1 }]);
      now += leaseMs;
      throw new Error("charge response lost");
    });
    try {
      await expect(claimPsnRead(env.DB, first, () => now, 1)).rejects.toThrow(
        "charge response lost",
      );
    } finally {
      spy.mockRestore();
    }
    expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 0, us: 0 }]);
    expect(await claimPsnRead(env.DB, detail(id), () => now, 1)).toMatchObject({ status: "read" });
    expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 1, us: 1 }]);
  },
);

it("seeks expired unstarted reservations using the production recovery query", async () => {
  const first = detail(1);
  const claim = await claimPsnRead(env.DB, first, () => noon, 1);
  if (claim.status !== "read") throw new Error("expected a read");
  const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${PSN_RECOVERY_QUERY}`)
    .bind(claim.claimUntil, 16)
    .all<{ detail: string }>();
  expect(plan.results.map((row) => row.detail).join(" ")).toContain(
    "SEARCH listing_dispatch USING INDEX listing_dispatch_psn_recovery",
  );
  expect(
    await env.DB.prepare(PSN_RECOVERY_QUERY)
      .bind(claim.claimUntil - 1, 16)
      .first(),
  ).toBeNull();
  const active = env.DB.prepare(PSN_RECOVERY_QUERY).bind(claim.claimUntil, 16);
  expect(await active.first("name")).toBe(`psn-read:${first.entry.key}`);
  await finishPsnRead(env.DB, first.entry.key, claim.startedAt, claim.claimId);
  expect(await active.first()).toBeNull();
});

it("preserves an earlier charge if the next write fails before commit", async () => {
  expect(await claimPsnRead(env.DB, detail(1), () => noon, 2)).toMatchObject({ status: "read" });
  const prototype: D1PreparedStatement = Object.getPrototypeOf(env.DB.prepare("SELECT 1"));
  const spy = vi.spyOn(prototype, "run").mockRejectedValueOnce(new Error("charge failed"));
  try {
    await expect(claimPsnRead(env.DB, detail(2), () => noon, 2)).rejects.toThrow("charge failed");
  } finally {
    spy.mockRestore();
  }
  expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 1, us: 1 }]);
});

it("cannot refund a replacement charge by repeating a stale refund", async () => {
  const first = detail(1);
  const claim = await claimPsnRead(env.DB, first, () => noon, 1);
  if (claim.status !== "read") throw new Error("expected a read");
  const now = noon + leaseMs;
  await deferChargedPsnRead(env.DB, first, claim, now);
  expect(await claimPsnRead(env.DB, detail(2), () => now, 1)).toMatchObject({ status: "read" });
  await deferChargedPsnRead(env.DB, first, claim, now);
  expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 1, us: 1 }]);
});

const setGate = (open: boolean) =>
  env.DB.prepare("UPDATE store_canary SET enabled_at = ? WHERE store = 'psn'")
    .bind(open ? 0 : null)
    .run();

it.each([false, true])(
  "ignores an old fulfilled delivery after pruning with gate open %s",
  async (open) => {
    await SimulatedPsn.reset();
    const first = detail(1);
    const old = new SimulatedPsn(noon, { us: 2 }, 1);
    old.deliver(first);
    await old.runUntil(noon);
    const next = new SimulatedPsn(noon + DAY_MS, { us: 2 }, 1);
    next.deliver({ ...first, sweepAt: next.now - 1 });
    await next.runUntil(next.now);
    expect([old.reads.length, next.reads.length]).toEqual([1, 1]);

    const fresh = new SimulatedPsn(noon + 5 * DAY_MS, { us: 2 }, 1);
    await wakeListingDispatch(fresh.env, fresh.now);
    expect(
      await env.DB.prepare(
        "SELECT name FROM listing_dispatch WHERE name GLOB 'psn-read:*'",
      ).first(),
    ).toBeNull();
    await setGate(open);
    fresh.deliver(first);
    await fresh.runUntil(fresh.now);
    expect(fresh.reads).toHaveLength(0);
    expect(await fresh.deferred()).toEqual(new Set());

    // The same old sweep can have a staged request made after the last confirmation.
    await setGate(false);
    const waiting = { ...first, stagedAt: next.now + leaseMs };
    fresh.deliver(waiting);
    await fresh.runUntil(fresh.now);
    expect(await fresh.deferred()).toEqual(new Set([waiting.entry.key]));
    await setGate(true);
    fresh.deliver({ kind: LISTING_DISPATCH });
    await fresh.runUntil(fresh.now + 2 * leaseMs);
    expect(fresh.reads).toMatchObject([{ key: waiting.entry.key, saved: true }]);
  },
);

it.each([
  { elapsed: leaseMs, accepted: false, interruptWake: false },
  { elapsed: 4 * DAY_MS + leaseMs, accepted: true, interruptWake: true },
])(
  "automatically settles an unissued read after $elapsed ms without the original delivery",
  async ({ elapsed, accepted, interruptWake }) => {
    await SimulatedPsn.reset();
    const start = midnight - 1;
    const old = new SimulatedPsn(start, { us: 2 }, 1);
    const first = { ...detail(1), stagedAt: start - 1 };
    const authorize = detailBudget.startPsnRead;
    const auth = vi.spyOn(detailBudget, "startPsnRead").mockImplementationOnce(async (...args) => {
      expect(await authorize(...args)).toBe(true);
      throw new Error("authorization response lost after commit");
    });
    const batch = env.DB.batch.bind(env.DB);
    let refunds = 0;
    const failRefund = vi.spyOn(env.DB, "batch").mockImplementation(async (statements) => {
      if (statements.length === 4 && refunds < 2) {
        refunds += 1;
        throw new Error("refund rejected");
      }
      return batch(statements);
    });
    const forwarded: unknown[] = [];
    let rejected = 0;
    old.env.REFRESH_QUEUE.send = async (body) => {
      rejected += 1;
      if (accepted) forwarded.push(body);
      throw new Error("refund send response lost");
    };
    try {
      old.deliver(first);
      await old.runUntil(start);
      expect([auth.mock.calls.length, refunds, rejected, old.reads.length]).toEqual([1, 2, 2, 0]);
    } finally {
      auth.mockRestore();
      failRefund.mockRestore();
    }
    const proof = () =>
      env.DB.prepare("SELECT name FROM listing_dispatch WHERE name GLOB 'psn-unissued:*'").first();
    expect(await proof()).not.toBeNull();

    await setGate(false);
    const now = start + elapsed;
    const fresh = new SimulatedPsn(now, { us: 2 }, 1);
    let wakeFailures = interruptWake ? 2 : 0;
    fresh.env.DB = {
      prepare: env.DB.prepare.bind(env.DB),
      batch: async (statements) => {
        if (wakeFailures > 0) {
          wakeFailures -= 1;
          throw new Error("recovery interrupted");
        }
        return batch(statements);
      },
    } as D1Database;
    await wakeListingDispatch(fresh.env, now);
    if (interruptWake) {
      expect(await proof()).not.toBeNull();
      expect((await totals())[0].total).toBe(1);
    }
    fresh.deliver({ kind: LISTING_DISPATCH });
    await fresh.runUntil(now + leaseMs);
    expect(await proof()).toBeNull();
    expect((await totals())[0].total).toBe(0);
    expect(await fresh.deferred()).toEqual(new Set([first.entry.key]));
    expect(fresh.reads).toHaveLength(0);
    const staged = () =>
      env.DB.prepare(
        "SELECT created_at, payload ->> '$.deferrals' AS deferrals FROM listing_dispatch WHERE name = ?",
      )
        .bind(`psn-detail:${first.sweepAt}:deferred:${first.entry.key}`)
        .first();
    expect(await staged()).toEqual({ created_at: first.stagedAt, deferrals: null });
    for (const body of forwarded) fresh.deliver(body);
    await fresh.runUntil(fresh.now);
    expect(await staged()).toEqual({ created_at: first.stagedAt, deferrals: null });

    await setGate(true);
    fresh.deliver({ kind: LISTING_DISPATCH }, fresh.now + leaseMs);
    await fresh.runUntil(fresh.now + 3 * leaseMs);
    expect(fresh.reads).toMatchObject([{ key: first.entry.key, saved: true }]);
    expect((await totals()).map(({ total }) => total)).toEqual([0, 1]);
  },
);

it("recovers orphaned reservations in bounded batches and preserves possibly started reads", async () => {
  await SimulatedPsn.reset();
  const now = noon + leaseMs;
  const psn = new SimulatedPsn(now, {}, 30);
  const expired = Array.from({ length: 17 }, (_, index) => detail(index + 1));
  for (const message of expired) {
    expect(await claimPsnRead(env.DB, message, () => noon, 30)).toMatchObject({ status: "read" });
  }
  const ambiguous = await claimPsnRead(env.DB, detail(18), () => noon, 30);
  if (ambiguous.status !== "read") throw new Error("expected an ambiguous charge");
  expect(await startPsnRead(env.DB, detail(18).entry.key, ambiguous)).toBe(true);
  const active = await claimPsnRead(env.DB, detail(19), () => now, 30);
  if (active.status !== "read") throw new Error("expected an active charge");

  await setGate(false);
  await wakeListingDispatch(psn.env, now);
  expect((await psn.deferred()).size).toBe(16);
  expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 3, us: 3 }]);
  expect((await dispatchListings(psn.env, now)).sent).toBe(0);
  expect(await psn.deferred()).toEqual(new Set(expired.map(({ entry }) => entry.key)));
  expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 2, us: 2 }]);
  expect(await startPsnRead(env.DB, detail(19).entry.key, active)).toBe(true);
});

it("settles a proof once after losing the refund response and preserves a replacement lease", async () => {
  await SimulatedPsn.reset();
  const first = detail(1);
  const orphan = await claimPsnRead(env.DB, first, () => noon, 2);
  if (orphan.status !== "read") throw new Error("expected an original charge");
  expect(await startPsnRead(env.DB, first.entry.key, orphan)).toBe(true);
  await detailBudget.recordUnissuedPsnRead(env.DB, first, orphan, noon);
  const now = noon + leaseMs;
  const fresh = new SimulatedPsn(now, {}, 2);
  const replacement = await claimPsnRead(env.DB, { ...first, sweepAt: now - 1 }, () => now, 2);
  if (replacement.status !== "read") throw new Error("expected a replacement charge");
  const batch = env.DB.batch.bind(env.DB);
  const lost = vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
    await batch(statements);
    throw new Error("refund response lost after commit");
  });
  try {
    await wakeListingDispatch(fresh.env, now);
  } finally {
    lost.mockRestore();
  }
  await deferChargedPsnRead(env.DB, first, orphan, now);
  expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 1, us: 1 }]);
  expect(await startPsnRead(env.DB, first.entry.key, replacement)).toBe(true);
  expect(await fresh.deferred()).toEqual(new Set([first.entry.key]));
  const row = await env.DB.prepare(
    "SELECT payload ->> '$.deferrals' AS deferrals FROM listing_dispatch WHERE name GLOB 'psn-detail:*'",
  ).first();
  expect(row).toEqual({ deferrals: null });
});

it.each([false, true])(
  "keeps deferred details when the canary closes after dispatch: %s",
  async (closeAfterSend) => {
    await SimulatedPsn.reset();
    const psn = new SimulatedPsn(noon + leaseMs, { us: 2 }, 1);
    const recovered = detail(1);
    const ordinary = detail(2);
    expect(await claimPsnRead(env.DB, recovered, () => noon, 1)).toMatchObject({ status: "read" });
    expect(await claimPsnRead(env.DB, ordinary, () => noon + 1, 1)).toEqual({ status: "deferred" });
    expect(await recoverPsnRead(env.DB, recovered, psn.now)).toBe(true);
    if (!closeAfterSend) await setGate(false);
    expect((await dispatchListings(psn.env, psn.now)).sent).toBe(closeAfterSend ? 1 : 0);
    await setGate(false);
    await psn.runUntil(psn.now);
    expect(await psn.deferred()).toEqual(new Set([recovered.entry.key, ordinary.entry.key]));
    expect(psn.reads).toHaveLength(0);

    psn.deliver(recovered);
    psn.deliver(ordinary);
    const defer = detailBudget.deferPsnRead;
    const retry = vi.spyOn(detailBudget, "deferPsnRead").mockImplementationOnce(async (...args) => {
      await defer(...args);
      throw new Error("closed-gate deferral response lost");
    });
    try {
      await psn.runUntil(noon + 5 * leaseMs);
      expect(retry.mock.calls.length).toBeGreaterThanOrEqual(3);
    } finally {
      retry.mockRestore();
    }
    expect((await dispatchListings(psn.env, noon + 5 * leaseMs)).sent).toBe(0);
    expect(await psn.deferred()).toEqual(new Set([recovered.entry.key, ordinary.entry.key]));

    await setGate(true);
    psn.faults = { duplicate: 1 };
    await psn.runUntil(midnight + 10 * leaseMs);
    expect(psn.reads).toHaveLength(2);
    expect(psn.reads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: recovered.entry.key, saved: true }),
        expect.objectContaining({ key: ordinary.entry.key, saved: true }),
      ]),
    );
    expect(await psn.deferred()).toEqual(new Set());
    expect((await totals()).map(({ total }) => total)).toEqual([1, 1]);
  },
);

it.each([
  { proof: "committed", newer: false },
  { proof: "response lost", newer: true },
  { proof: "unavailable", newer: false },
])(
  "handles failed authorization refund with proof $proof and newer lease $newer",
  async ({ proof, newer }) => {
    await SimulatedPsn.reset();
    const start = newer ? midnight - leaseMs : noon;
    const psn = new SimulatedPsn(start, { us: 1 }, 1);
    const first = detail(1);
    const authorize = startPsnRead;
    let replacementId: string | undefined;
    const spy = vi.spyOn(detailBudget, "startPsnRead").mockImplementationOnce(async (...args) => {
      expect(await authorize(...args)).toBe(true);
      if (newer) {
        const replacement = await claimPsnRead(env.DB, first, () => midnight, 1);
        if (replacement.status !== "read") throw new Error("expected a replacement charge");
        replacementId = replacement.claimId;
        expect(await authorize(env.DB, first.entry.key, replacement)).toBe(true);
      }
      throw new Error("authorization committed but the response was lost");
    });
    const batch = env.DB.batch.bind(env.DB);
    let refundFailures = 0;
    const refund = vi.spyOn(env.DB, "batch").mockImplementation(async (statements) => {
      if (statements.length === 4 && refundFailures < 2) {
        refundFailures++;
        throw new Error("refund failed before commit");
      }
      return batch(statements);
    });
    const prepare = env.DB.prepare.bind(env.DB);
    let proofWrites = 0;
    const proofSpy = vi.spyOn(env.DB, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (
        proof !== "committed" &&
        sql.includes("ON CONFLICT (name) DO NOTHING") &&
        sql.includes("VALUES (?1, ?2, ?3)")
      ) {
        const bind = statement.bind.bind(statement);
        vi.spyOn(statement, "bind").mockImplementation((...values) => {
          const bound = bind(...values);
          if (typeof values[0] === "string" && values[0].startsWith("psn-unissued:")) {
            const run = bound.run.bind(bound);
            vi.spyOn(bound, "run").mockImplementation(async () => {
              proofWrites++;
              if (proof === "response lost") await run();
              throw new Error("proof write failed");
            });
          }
          return bound;
        });
      }
      return statement;
    });
    const send = psn.env.REFRESH_QUEUE.send;
    let queueFailures = 0;
    psn.env.REFRESH_QUEUE.send = async () => {
      queueFailures++;
      throw new Error("refund send failed before acceptance");
    };
    try {
      psn.deliver(first);
      await psn.runUntil(start);
      expect(psn.reads).toHaveLength(0);
      expect(refundFailures).toBe(2);
      expect(queueFailures).toBe(2);
      expect(proofWrites).toBe(proof === "committed" ? 0 : 2);
      expect((await totals()).map(({ total }) => total)).toEqual(newer ? [1, 1] : [1]);
    } finally {
      refund.mockRestore();
      spy.mockRestore();
      proofSpy.mockRestore();
      psn.env.REFRESH_QUEUE.send = send;
    }

    // A fresh binding to the same database cannot see the previous delivery's WeakMap.
    let lostRefundResponse = false;
    psn.env.DB = {
      prepare,
      batch: async (statements: D1PreparedStatement[]) => {
        const result = await batch(statements);
        if (newer && statements.length === 5 && !lostRefundResponse) {
          lostRefundResponse = true;
          throw new Error("recovery refund committed but the response was lost");
        }
        return result;
      },
    } as D1Database;
    await setGate(false);
    psn.deliver(first, start + leaseMs);
    await psn.runUntil(start + leaseMs);
    expect(psn.reads).toHaveLength(0);
    expect(await psn.deferred()).toEqual(new Set([first.entry.key]));
    const used = proof === "unavailable" ? 1 : 0;
    expect(await totals()).toEqual([
      { name: "psn-budget:2026-12-02", total: used, us: used },
      ...(newer ? [{ name: "psn-budget:2026-12-03", total: 1, us: 1 }] : []),
    ]);
    if (newer) {
      expect(lostRefundResponse).toBe(true);
      expect(
        await prepare("SELECT payload ->> '$.claimId' AS id FROM listing_dispatch WHERE name = ?")
          .bind(`psn-read:${first.entry.key}`)
          .first("id"),
      ).toBe(replacementId);
      expect(
        await prepare(
          "SELECT payload ->> ? AS region FROM listing_dispatch WHERE name = 'psn-budget:2026-12-03'",
        )
          .bind(`$.charges.${replacementId}`)
          .first("region"),
      ).toBe("us");
    }

    await setGate(true);
    await psn.runUntil(start + 10 * leaseMs);
    const canRead = !newer && proof !== "unavailable";
    expect(psn.reads).toHaveLength(canRead ? 1 : 0);
    if (canRead) expect(psn.reads[0]).toMatchObject({ key: first.entry.key, saved: true });
  },
);

async function delayedRefundsAfterPruning() {
  await SimulatedPsn.reset();
  const start = midnight - 1;
  const first = { ...detail(0), stagedAt: start - 1 };
  const old = new SimulatedPsn(start, { us: 1 }, 1);
  const startPsnReadBeforeFault = detailBudget.startPsnRead;
  const authorization = vi
    .spyOn(detailBudget, "startPsnRead")
    .mockImplementationOnce(async (...args) => {
      expect(await startPsnReadBeforeFault(...args)).toBe(true);
      throw new Error("authorization response lost after commit");
    });
  const batch = env.DB.batch.bind(env.DB);
  const prepare = env.DB.prepare.bind(env.DB);
  let refundFailures = 0;
  let proofFailures = 0;
  old.env.DB = {
    batch: async (statements) => {
      if (statements.length === 4) {
        refundFailures++;
        throw new Error("refund rejected before commit");
      }
      return batch(statements);
    },
    prepare: (sql) => {
      const statement = prepare(sql);
      const bind = statement.bind.bind(statement);
      vi.spyOn(statement, "bind").mockImplementation((...values) => {
        const bound = bind(...values);
        if (
          sql.includes("INSERT INTO listing_dispatch") &&
          String(values[0]).startsWith("psn-unissued:")
        ) {
          vi.spyOn(bound, "run").mockImplementation(async () => {
            proofFailures++;
            throw new Error("proof rejected before commit");
          });
        }
        return bound;
      });
      return statement;
    },
  } as D1Database;

  const accepted: unknown[] = [];
  old.env.REFRESH_QUEUE.send = async (body) => {
    accepted.push(structuredClone(body));
    throw new Error("refund queue response lost after acceptance");
  };
  try {
    old.deliver(first);
    await old.runUntil(start);
    expect([
      authorization.mock.calls.length,
      refundFailures,
      proofFailures,
      accepted.length,
      old.reads.length,
    ]).toEqual([1, 2, 2, 2, 0]);
  } finally {
    authorization.mockRestore();
  }
  expect(accepted[0]).toMatchObject({
    ...first,
    refund: { claimId: expect.any(String), startedAt: start, claimUntil: start + leaseMs },
  });
  expect(accepted[1]).toEqual(accepted[0]);
  expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 1, us: 1 }]);
  const records = () =>
    prepare("SELECT name FROM listing_dispatch ORDER BY name").all<{ name: string }>();
  expect((await records()).results.map(({ name }) => name)).toEqual([
    "psn-budget:2026-12-02",
    `psn-read:${first.entry.key}`,
  ]);

  const now = midnight + 4 * DAY_MS;
  const fresh = new SimulatedPsn(now, { us: 1 }, 1);
  await setGate(false);
  await wakeListingDispatch(fresh.env, now);
  expect((await records()).results).toEqual([]);

  return { first, accepted, fresh };
}

function deferredRow(message: PriceDetailMessage) {
  return env.DB.prepare("SELECT created_at, sent_at, payload FROM listing_dispatch WHERE name = ?")
    .bind(`psn-detail:${message.sweepAt}:deferred:${message.entry.key}`)
    .first<{ created_at: number; sent_at: number | null; payload: string }>();
}

it.each([
  { open: false, failure: "none" },
  { open: true, failure: "after commit" },
  { open: true, failure: "before commit" },
])(
  "restages late refund deliveries after pruning with gate open $open and failure $failure",
  async ({ open, failure }) => {
    const { first, accepted, fresh } = await delayedRefundsAfterPruning();
    await setGate(open);
    const batch = env.DB.batch.bind(env.DB);
    let responseFailures = 0;
    fresh.env.DB = {
      prepare: env.DB.prepare.bind(env.DB),
      batch: async (statements) => {
        if (failure !== "none" && responseFailures < 2) {
          responseFailures++;
          if (failure === "after commit") await batch(statements);
          throw new Error(`late refund failed ${failure}`);
        }
        return batch(statements);
      },
    } as D1Database;

    const errors = vi.spyOn(console, "error");
    try {
      fresh.deliver(accepted[0]);
      await fresh.runUntil(fresh.now);
      const stagedBeforeRetry = await deferredRow(first);
      if (failure === "none") {
        expect(responseFailures).toBe(0);
      } else {
        expect(responseFailures).toBe(2);
        expect(errors).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "queue_failed",
            error: `late refund failed ${failure}`,
          }),
        );
        if (failure === "before commit") expect(stagedBeforeRetry).toBeNull();
        else expect(stagedBeforeRetry).toMatchObject({ created_at: first.stagedAt, sent_at: null });
        await fresh.runUntil(fresh.now + 4 * leaseMs);
        if (failure === "after commit") expect(await deferredRow(first)).toEqual(stagedBeforeRetry);
      }
    } finally {
      errors.mockRestore();
    }

    const pending = await deferredRow(first);
    expect(pending).toMatchObject({ created_at: first.stagedAt, sent_at: null });
    fresh.deliver(accepted[1]);
    await fresh.runUntil(fresh.now);
    expect(await deferredRow(first)).toEqual(pending);
    expect(await fresh.deferred()).toEqual(new Set([first.entry.key]));
    expect(fresh.reads).toHaveLength(0);

    if (!open) {
      expect(await dispatchListings(fresh.env, fresh.now)).toEqual({ sent: 0 });
      await setGate(true);
      await fresh.runUntil(fresh.now + leaseMs);
    }
    const dispatched: unknown[] = [];
    const sendBatch = fresh.env.REFRESH_QUEUE.sendBatch;
    fresh.env.REFRESH_QUEUE.sendBatch = async (messages) => {
      for (const { body } of messages) dispatched.push(body);
      return { metadata: { metrics: { backlogCount: dispatched.length, backlogBytes: 0 } } };
    };
    expect(await dispatchListings(fresh.env, fresh.now)).toMatchObject({ sent: 1 });
    fresh.env.REFRESH_QUEUE.sendBatch = sendBatch;
    const sent = await deferredRow(first);
    expect(sent).toMatchObject({ sent_at: fresh.now });
    fresh.deliver(accepted[0]);
    await fresh.runUntil(fresh.now);
    expect(await deferredRow(first)).toEqual(sent);
    expect(await fresh.deferred()).toEqual(new Set());

    for (const body of dispatched) fresh.deliver(body);
    await fresh.runUntil(fresh.now);
    fresh.deliver(accepted[1]);
    await fresh.runUntil(fresh.now + 2 * leaseMs);
    expect(await deferredRow(first)).toEqual(sent);
    expect(fresh.reads).toMatchObject([{ key: first.entry.key, saved: true }]);
    expect(await totals()).toEqual([{ name: "psn-budget:2026-12-07", total: 1, us: 1 }]);
  },
);

it("preserves newer pending work and a started replacement when an old refund arrives after pruning", async () => {
  const { first, accepted, fresh } = await delayedRefundsAfterPruning();
  const newer = { ...first, stagedAt: fresh.now - 1 };
  await detailBudget.deferPsnRead(env.DB, newer, fresh.now);
  const pending = await deferredRow(newer);
  expect(pending).toMatchObject({ created_at: newer.stagedAt, sent_at: null });
  const replacement = await claimPsnRead(env.DB, newer, () => fresh.now, 1);
  if (replacement.status !== "read") throw new Error("expected a replacement charge");
  expect(await startPsnRead(env.DB, newer.entry.key, replacement)).toBe(true);
  const lease = () =>
    env.DB.prepare("SELECT payload FROM listing_dispatch WHERE name = ?")
      .bind(`psn-read:${newer.entry.key}`)
      .first("payload");
  const started = await lease();
  for (const body of accepted) fresh.deliver(body);
  await fresh.runUntil(fresh.now);
  expect(await deferredRow(newer)).toEqual(pending);
  expect(await lease()).toEqual(started);
  expect(await totals()).toEqual([{ name: "psn-budget:2026-12-07", total: 1, us: 1 }]);
  expect(
    await env.DB.prepare("SELECT payload ->> ? AS region FROM listing_dispatch WHERE name = ?")
      .bind(`$.charges.${replacement.claimId}`, "psn-budget:2026-12-07")
      .first("region"),
  ).toBe("us");
  expect(fresh.reads).toHaveLength(0);
});

it("skips a pruned refund when a later successful sweep has satisfied the detail", async () => {
  const { first, accepted, fresh } = await delayedRefundsAfterPruning();
  await setGate(true);
  fresh.startSweep();
  await fresh.runUntil(fresh.now + 3 * leaseMs);
  for (const body of accepted) fresh.deliver(body);
  await fresh.runUntil(fresh.now);
  expect(await deferredRow(first)).toBeNull();
  expect(await fresh.deferred()).toEqual(new Set());
  expect(fresh.reads).toMatchObject([{ key: first.entry.key, saved: true }]);
  expect(await totals()).toEqual([{ name: "psn-budget:2026-12-07", total: 1, us: 1 }]);
});
