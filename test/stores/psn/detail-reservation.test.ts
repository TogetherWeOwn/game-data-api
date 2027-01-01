import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { PriceDetailMessage } from "../../../src/prices/types";
import { psnAdapter, PSN_ADAPTER_REGIONS } from "../../../src/stores/psn/adapter";
import {
  claimPsnRead,
  deferChargedPsnRead,
  finishPsnRead,
} from "../../../src/stores/psn/detail-budget";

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
  await env.DB.prepare("DELETE FROM listing_dispatch").run();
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
  expect(await claimPsnRead(env.DB, first, () => noon, 1)).toMatchObject({ status: "read" });

  expect(await claimPsnRead(env.DB, first, () => noon + leaseMs, 1)).toEqual({
    status: "deferred",
  });
  expect(await claimPsnRead(env.DB, detail(2), () => noon + leaseMs, 1)).toEqual({
    status: "deferred",
  });
  expect(await totals()).toEqual([{ name: "psn-budget:2026-12-02", total: 1, us: 1 }]);
});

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

it("finds the active lease through the UTC day and expiry index", async () => {
  const first = detail(1);
  const claim = await claimPsnRead(env.DB, first, () => noon, 1);
  if (claim.status !== "read") throw new Error("expected a read");
  const query = `SELECT name FROM listing_dispatch WHERE name GLOB 'psn-read:*'
    AND payload ->> '$.reservationDay' = ?1 AND payload ->> '$.claimUntil' > ?2`;
  const args = ["2026-12-02", noon];
  const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${query}`)
    .bind(...args)
    .all<{ detail: string }>();
  expect(plan.results.map((row) => row.detail).join(" ")).toContain(
    "SEARCH listing_dispatch USING INDEX listing_dispatch_psn_reservation",
  );
  const active = env.DB.prepare(query).bind(...args);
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
