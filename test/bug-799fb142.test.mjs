import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { call, createAccount, migrate } from "./helpers";

const first = "2026-12-01T10:07:00.000Z";
const second = "2026-12-01T10:30:00.000Z";
let ranks;

beforeAll(async () => {
  await migrate();
  const { key } = await createAccount({ plan: "internal" });
  await env.DB.prepare("INSERT INTO global_app (appid, tier) VALUES (101, 1), (102, 1)").run();

  const pending = [];
  const bindings = {
    ...env,
    REFRESH_QUEUE: {
      async send(body) {
        pending.push(body);
      },
      async sendBatch(batch) {
        pending.push(...batch.map(({ body }) => body));
      },
    },
  };
  async function deliver(kind) {
    const index = pending.findIndex((job) => job.kind === kind);
    expect(index, kind).toBeGreaterThanOrEqual(0);
    const [body] = pending.splice(index, 1);
    const message = { body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
    await worker.queue({ queue: "test", messages: [message] }, bindings);
    expect(message.ack).toHaveBeenCalledOnce();
  }

  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(first));
  async function sample(time) {
    clock.mockReturnValue(Date.parse(time));
    await deliver("global.slot");
    await deliver("global.sample");
    const response = await call("/v1/ranks?view=display", { key });
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data.map((rank) => rank.steam_appid)).toEqual([101, 102]);
    return data;
  }

  const steam = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const appid = new URL(url).searchParams.get("appid");
    if (Date.now() === Date.parse(second) && appid === "102") {
      return Response.json({ response: { result: 42 } }, { status: 404 });
    }
    const players = Date.now() === Date.parse(first) ? 7 : 0;
    return Response.json({ response: { result: 1, player_count: players } });
  });
  try {
    await worker.scheduled({ cron: "7 * * * *", scheduledTime: Date.now() }, bindings);
    for (const rank of await sample(first)) {
      expect(rank.display.players.now).toBe(7);
      expect(rank.steam_trend).toMatchObject({ sampled_at: first, sample_count_24h: 1 });
    }
    ranks = await sample(second);
  } finally {
    steam.mockRestore();
    clock.mockRestore();
  }
});

it("counts a genuine Steam zero as a fresh observation", () => {
  expect(ranks[0]).toMatchObject({
    display: { players: { now: 0, sampled_at: second } },
    steam_trend: { sampled_at: second, sample_count_24h: 2 },
  });
});

it("bug 799fb142: keeps the last player count, sample time and history when Steam has no stats", () => {
  expect(ranks[1]).toMatchObject({
    display: { players: { now: 7, sampled_at: first } },
    steam_trend: { sampled_at: first, sample_count_24h: 1 },
  });
});
