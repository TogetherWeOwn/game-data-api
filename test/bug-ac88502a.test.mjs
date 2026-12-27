import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { readIgdbGame } from "../src/catalog/igdb";
import { importIgdbGames } from "../src/catalog/repository";
import worker from "../src/index";
import { call, createAccount, migrate } from "./helpers";

const now = Date.parse("2026-12-03T06:07:00Z");
const ids = Array.from({ length: 26 }, (_, i) => String(i + 1).padStart(12, "0"));
let key;
let job;

beforeAll(async () => {
  await migrate();
  key = (await createAccount({ plan: "internal" })).key;
  await importIgdbGames(
    env.DB,
    ids.map((external_id, i) => ({
      ...readIgdbGame({ id: i + 1, name: `Game Pass fixture ${i + 1}` }),
      external_ids: [{ provider: "xbox", external_id }],
    })),
  );

  const sent = [];
  const queue = {
    send: async (body) => sent.push(body),
    sendBatch: async (batch) => sent.push(...batch.map(({ body }) => body)),
  };
  await worker.scheduled(
    { scheduledTime: now, cron: "7 * * * *" },
    { ...env, REFRESH_QUEUE: queue },
  );
  job = sent.find(
    ({ kind, service }) => kind === "subscription.refresh" && service === "game-pass",
  );
  expect(job).toBeDefined();
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM subscription_memberships"),
    env.DB.prepare("DELETE FROM subscription_refreshes"),
  ]);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function emerald(firstSkip) {
  return async (_url, init) => {
    const { Filters, EncodedCT } = JSON.parse(init.body);
    const firstOrder = JSON.parse(atob(Filters)).orderby.choices[0].id === "ReleaseDate desc";
    const visible = firstOrder ? ids.slice(0, 25) : ids.toReversed();
    const start = EncodedCT ? JSON.parse(atob(EncodedCT)).SkipCount : 0;
    const products = visible.slice(start, start + 25).map((productId) => ({ productId }));
    const token = { HasMore: true, SkipCount: firstOrder ? firstSkip : 25, TotalCount: 26 };
    const encodedCT = EncodedCT ? null : btoa(JSON.stringify(token));
    return Response.json({
      channels: { BROWSE: { products, totalItems: 26, encodedCT } },
      productSummaries: products.map((product) => ({
        ...product,
        productKind: "Game",
        availableOn: ["PC", "XboxOne", "XboxSeriesX"],
        includedWithPassesProductIds: ["CFQ7TTC0KGQ8", "CFQ7TTC0KHS0"],
      })),
    });
  };
}

async function refresh(firstSkip) {
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(emerald(firstSkip));
  const message = { body: job, id: "game-pass", attempts: 1, ack: vi.fn(), retry: vi.fn() };
  await worker.queue({ queue: "refresh", messages: [message] }, env);
  fetch.mockRestore();

  const { data } = await (await call("/v1/subscriptions/game-pass/games", { key })).json();
  const { subscriptions } = await (await call("/v1/health")).json();
  return {
    status: subscriptions["game-pass"].status,
    memberships: data.length,
    recoveredOn: data.filter((row) => row.store_id === ids[25]).map((row) => row.platform),
  };
}

const complete = {
  status: "ready",
  memberships: 78,
  recoveredOn: ["pc", "xbox-one", "xbox-series"],
};

it("recovers the missing Game Pass game in another order after an empty final page", async () => {
  expect(await refresh(25)).toEqual(complete);
});

it("bug ac88502a: Game Pass publishes all games when Xbox skips to the total and another order returns the missing game", async () => {
  expect(await refresh(26)).toEqual(complete);
});
