import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { modeTimeError, smokeWinterSale } from "../scripts/smoke-winter-sale";
import { applyOffers } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import { EXAMPLE_GAME, STEAM_WINTER_SALE_2026 } from "../src/public-api";
import { call, createAccount, migrate } from "./helpers";

const opening = Date.parse(STEAM_WINTER_SALE_2026.startsAt);
const fixtures = [
  { region: "us", currency: "USD", regular: 5_999, sale: 3_599 },
  { region: "gb", currency: "GBP", regular: 4_999, sale: 2_999 },
] as const;

async function seedPrice(when: number, onSale: boolean) {
  for (const { region, currency, regular, sale } of fixtures) {
    await applyOffers(env, steamAdapter, {
      region,
      checkKey: "winter-opening-fixture",
      bodyHash: String(when),
      fetchedAt: when,
      unconfirmedIds: [],
      rawResponses: [{ url: "https://store.steampowered.com/", body: "synthetic" }],
      offers: [
        {
          productId: EXAMPLE_GAME.steamAppId,
          status: "priced",
          currency,
          initialMinor: regular,
          finalMinor: onSale ? sale : regular,
          discountPercent: onSale ? 40 : 0,
        },
      ],
    });
  }
}

it("rehearses the bounded guide smoke on both sides of the Winter Sale opening", async () => {
  await migrate();
  const keys = {
    free: (await createAccount({ plan: "free" })).key,
    starter: (await createAccount({ plan: "starter" })).key,
  };
  const send = (path: string, key: string) => call(path, { key });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(opening - 1);
    await seedPrice(opening - 60_000, false);

    const before = await smokeWinterSale("pre-opening", keys, send);
    expect(before).toMatchObject(
      fixtures.flatMap(({ region, currency, regular }) => [
        {
          market: region,
          currency,
          check: "free-price",
          status: 200,
          outcome: "priced",
          finalMinor: regular,
          ok: true,
        },
        {
          market: region,
          check: "free-lows",
          status: 403,
          errorCode: "entitlement_required",
          ok: true,
        },
        {
          market: region,
          currency,
          check: "starter-lows",
          status: 200,
          outcome: "historical_lows",
          ok: true,
        },
        {
          market: region,
          check: "starter-event",
          status: 404,
          errorCode: "sale_event_not_found",
          outcome: "before_opening",
          ok: true,
        },
      ]),
    );

    vi.setSystemTime(opening);
    const at = await smokeWinterSale("opening", keys, send);
    expect(at.filter(({ check }) => check === "starter-event")).toMatchObject(
      fixtures.map(({ region, currency }) => ({
        market: region,
        currency,
        status: 200,
        outcome: "no_qualifying_observation",
        ok: true,
      })),
    );

    vi.setSystemTime(opening + 1);
    await seedPrice(opening + 1, true);
    const after = await smokeWinterSale("opening", keys, send);
    expect(after.filter(({ check }) => check === "starter-event")).toMatchObject(
      fixtures.map(({ region, currency, sale }) => ({
        market: region,
        currency,
        status: 200,
        outcome: "observed_sale_low",
        finalMinor: sale,
        observedAt: new Date(opening + 1).toISOString(),
        ok: true,
      })),
    );
    const all = [...before, ...at, ...after];
    expect(all).toHaveLength(24);
    expect(all.every(({ ok, requestId }) => ok && requestId)).toBe(true);

    await env.DB.prepare("UPDATE price_sale_event SET cancelled_at = ? WHERE id = ?")
      .bind(opening + 1, STEAM_WINTER_SALE_2026.id)
      .run();
    const missing = await smokeWinterSale("opening", keys, send);
    expect(missing.filter(({ ok }) => !ok)).toMatchObject(
      fixtures.map(({ region }) => ({
        market: region,
        check: "starter-event",
        status: 404,
        outcome: "event_missing_at_opening",
        errorCode: "sale_event_not_found",
        requestId: expect.any(String),
      })),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("runs each smoke mode only in its UTC window", () => {
  const at = (iso: string) => Date.parse(iso);
  const cohort = (iso: string) => modeTimeError("opening-cohort", at(iso));
  expect(cohort("2026-12-17T18:06:59.999Z")).toMatch(/18:07 and 19:00/);
  expect(cohort("2026-12-17T18:07:00.000Z")).toBeNull();
  expect(cohort("2026-12-17T18:59:59.999Z")).toBeNull();
  expect(cohort("2026-12-17T19:00:00.000Z")).toMatch(/18:07 and 19:00/);
  expect(modeTimeError("pre-opening", at("2026-12-17T17:59:59.999Z"))).toBeNull();
  expect(modeTimeError("pre-opening", at("2026-12-17T18:00:00.000Z"))).toMatch(/Choose the mode/);
  expect(modeTimeError("opening", at("2026-12-17T17:59:59.999Z"))).toMatch(/Choose the mode/);
  expect(modeTimeError("opening", at("2026-12-17T18:00:00.000Z"))).toBeNull();
});
