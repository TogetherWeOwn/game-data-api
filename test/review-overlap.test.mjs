import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import worker from "../src/index";
import { call, createAccount, migrate } from "./helpers";

it("keeps a pending first count and the hourly schedule set by a later no-stats check", async () => {
  await migrate();
  const { key } = await createAccount({ plan: "internal" });
  const halfHour = 30 * 60_000;
  const overlap = Date.parse("2026-12-03T10:30:00Z");
  const pending = Promise.withResolvers();
  const release = Promise.withResolvers();
  const requested = [];

  async function slot(at) {
    vi.setSystemTime(at);
    const jobs = [{ body: { kind: "global.slot", slot: Math.floor(at / halfHour) * halfHour } }];
    const target = { ...env, REFRESH_QUEUE: { sendBatch: async (batch) => jobs.push(...batch) } };
    for (const { body } of jobs) {
      const message = { body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
      await worker.queue({ queue: "refresh", messages: [message] }, target);
      expect(message.ack).toHaveBeenCalledOnce();
    }
  }

  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    requested.push(Number(new URL(url).searchParams.get("appid")));
    if (Date.now() >= overlap) return Response.json({ response: { result: 42 } }, { status: 404 });
    if (Date.now() === overlap - 1000) {
      if (requested.length === 2) pending.resolve();
      await release.promise;
      return Response.json({ response: { result: 1, player_count: 11 } });
    }
    return Response.json({ response: { result: 1, player_count: 7 } });
  });

  try {
    await env.DB.prepare("INSERT INTO global_app(appid, tier) VALUES (731, 2)").run();
    await slot(overlap - 3 * halfHour);
    await env.DB.prepare("INSERT INTO global_app(appid, tier) VALUES (730, 1)").run();
    requested.length = 0;
    const earlier = slot(overlap - 1000);
    await pending.promise;
    await slot(overlap);
    vi.setSystemTime(overlap + 1000);
    release.resolve();
    await earlier;

    expect(requested.sort()).toEqual([730, 730, 731, 731]);
    const response = await call("/v1/ranks?view=display", { key });
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect.soft(data.map((row) => [row.steam_appid, row.display.players.now])).toEqual([
      [730, 11],
      [731, 11],
    ]);

    requested.length = 0;
    await slot(overlap + halfHour);
    expect(requested).toEqual([730]);
  } finally {
    release.resolve();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
