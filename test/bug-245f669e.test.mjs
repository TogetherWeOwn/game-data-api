import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { applyOffers } from "../src/prices/refresh";
import { nuuvemAdapter } from "../src/stores/nuuvem/adapter";
import { call } from "./helpers";

const at = (minute) => Date.UTC(2026, 11, 11, 12, minute);
const opened = {
  cadence_hours: 1,
  observed_sale_window: {
    state: "open",
    opened_at: new Date(at(35)).toISOString(),
    closed_at: null,
  },
};

async function seedBaseline() {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO store_canary
      (store, last_run_at, last_pass_at, streak_started_at, enabled_at, runs, passes, streak_runs)
      VALUES ('nuuvem', ?1, ?1, ?2, ?2, 6, 6, 6)`).bind(at(-53), at(-72 * 60)),
    ...Array.from({ length: 72 }, (_, i) =>
      env.DB.prepare(`INSERT INTO store_discount_sample
        (store, sampled_at, priced, discounted, elevated, in_window)
        VALUES ('nuuvem', ?1, 20, 2, 0, 0)`).bind(at(7 - (i + 1) * 60)),
    ),
  ]);
}

function refresh(minute, priced = 20) {
  vi.setSystemTime(at(minute));
  const offers = Array.from({ length: 20 }, (_, i) => {
    const productId = (i + 1).toString(16).padStart(24, "0");
    if (i >= priced) return { productId, status: "unavailable" };
    return {
      productId,
      status: "priced",
      currency: "BRL",
      initialMinor: 1000,
      finalMinor: i < 10 ? 500 : 1000,
      discountPercent: i < 10 ? 50 : 0,
    };
  });
  return applyOffers(env, nuuvemAdapter, {
    region: "br",
    checkKey: "nuuvem:br:best-sellers",
    fetchedAt: at(minute),
    offers,
    unconfirmedIds: [],
    rawResponses: [],
    bodyHash: `listing-${priced}`,
  });
}

async function canary() {
  const response = await call("/v1/health");
  expect(response.status).toBe(200);
  return (await response.json()).prices.nuuvem.canary;
}

async function replay(pricedAtConfirmation) {
  await seedBaseline();
  const bindings = { ...env, REFRESH_QUEUE: { async send() {}, async sendBatch() {} } };
  const tick = (minute, delivered = minute) => {
    vi.setSystemTime(at(delivered));
    const cron = minute % 60 === 35 ? "*/5 * * * *" : "7 * * * *";
    return worker.scheduled({ cron, scheduledTime: at(minute), noRetry() {} }, bindings);
  };

  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    await refresh(0);
    await tick(7);
    await refresh(20);
    await tick(35);
    expect(await canary()).toMatchObject(opened);
    await tick(67);

    await refresh(90, pricedAtConfirmation);
    await tick(95);
    const before = await canary();
    await refresh(110);
    await tick(127);
    expect(await canary()).toEqual(before);

    // Redeliver 13:35 after the 14:07 sample, past the one-minute health cache.
    await tick(95, 129);
    return { before, after: await canary() };
  } finally {
    vi.useRealTimers();
    log.mockRestore();
  }
}

it("keeps the original sale open when all 20 products stayed priced", async () => {
  const { before, after } = await replay(20);
  expect(before).toMatchObject(opened);
  expect(after).toEqual(before);
});

describe("when one product becomes unavailable", () => {
  const closed = {
    cadence_hours: 6,
    observed_sale_window: {
      state: "closed",
      opened_at: new Date(at(35)).toISOString(),
      closed_at: new Date(at(95)).toISOString(),
    },
  };
  let afterReplay;

  beforeAll(async () => {
    const { before, after } = await replay(19);
    expect(before).toMatchObject(closed);
    afterReplay = after;
  });

  it("bug 245f669e: replaying the confirmation that closed a sale keeps it closed", () => {
    expect(afterReplay).toMatchObject(closed);
  });
});
