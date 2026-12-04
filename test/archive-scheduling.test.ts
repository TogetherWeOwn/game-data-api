import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import { archiveDay, archiveMarkerKey, archivePrefix } from "../src/prices/archive";
import { ADAPTERS, DAY_MS, HOUR_MS, utcDay } from "../src/prices/engine";
import { runScheduler } from "../src/prices/scheduler";
import type { PriceArchiveMessage } from "../src/prices/types";
import { migrate } from "./helpers";

beforeAll(migrate);

function dataWith(overrides: Partial<R2Bucket>): R2Bucket {
  return new Proxy(env.DATA, {
    get(target, key: keyof R2Bucket) {
      return overrides[key] ?? target[key].bind(target);
    },
  });
}

it("checks seven completed days for every store with one LIST and queues a day without a marker", async () => {
  const now = Date.parse("2026-12-02T01:07:00Z");
  const stores = Object.keys(ADAPTERS);
  const days = Array.from({ length: 7 }, (_, index) => utcDay(now - (index + 1) * DAY_MS));
  await Promise.all(stores.flatMap((store) => days.map((day) =>
    env.DATA.put(archiveMarkerKey(store, day), JSON.stringify({ store, day, parts: 0, rows: 0 })),
  )));
  const list = vi.fn(env.DATA.list.bind(env.DATA));
  const get = vi.fn(env.DATA.get.bind(env.DATA));
  const head = vi.fn(env.DATA.head.bind(env.DATA));
  const archives: PriceArchiveMessage[] = [];
  const queue = {
    sendBatch: async (batch: { body: PriceArchiveMessage }[]) => {
      archives.push(...batch.map(({ body }) => body).filter(({ kind }) => kind === "price.archive"));
    },
  } as unknown as Queue;
  const scheduledEnv = { ...env, DATA: dataWith({ list, get, head }), REFRESH_QUEUE: queue };

  await runScheduler(scheduledEnv, now);
  expect(list.mock.calls.filter(([options]) => options?.prefix?.startsWith("history/"))).toHaveLength(1);
  expect(get.mock.calls.filter(([key]) => key.startsWith("history/"))).toHaveLength(0);
  expect(head.mock.calls.filter(([key]) => key.startsWith("history/"))).toHaveLength(0);
  expect(archives).toEqual([]);

  list.mockImplementationOnce((options) => {
    expect(options?.prefix).toBe("ingest/");
    return env.DATA.list(options);
  }).mockRejectedValueOnce(new Error("LIST unavailable"));
  await runScheduler(scheduledEnv, now);
  expect(head).toHaveBeenCalledWith(archiveMarkerKey("steam", days[0]));
  expect(archives).toEqual([]);

  const [day, legacyDay] = days;
  await env.DATA.delete([archiveMarkerKey("steam", day), archiveMarkerKey("steam", legacyDay)]);
  await env.DATA.put(`${archivePrefix("steam", day)}part-00000.ndjson`, "partial\n");
  const marker = "legacy marker with unreadable metadata";
  await env.DATA.put(`${archivePrefix("steam", legacyDay)}_complete.json`, marker);

  const archive = { kind: "price.archive", store: "steam", day };
  await runScheduler(scheduledEnv, now + HOUR_MS);
  expect(archives).toEqual([archive]);
  expect(await (await env.DATA.get(archiveMarkerKey("steam", legacyDay)))?.text()).toBe(marker);
  await runScheduler(scheduledEnv, now + 2 * HOUR_MS);
  expect(archives).toEqual([archive]);
  await runScheduler(scheduledEnv, now + 3 * HOUR_MS);
  expect(archives).toEqual([archive, archive]);
});

it("publishes markers after the parts and resumes publication after an interrupted retry", async () => {
  const store = "steam";
  const day = "2026-12-08";
  const start = Date.parse(`${day}T00:00:00Z`);
  await env.DB.prepare(
    `WITH RECURSIVE products(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM products WHERE id < 5001)
     INSERT INTO game_price_snapshot
       (store, product_id, region, observed_at, status, state_key, source_route, fetch_step, api_sellable, source_ref)
     SELECT 'steam', CAST(id AS TEXT), 'us', ?1, 'no_price', 'test', 'store_api', 'direct', 1, 'test' FROM products`,
  ).bind(start).run();
  const part = `${archivePrefix(store, day)}part-00000.ndjson`;
  const lastPart = `${archivePrefix(store, day)}part-00001.ndjson`;
  const legacy = `${archivePrefix(store, day)}_complete.json`;
  const marker = archiveMarkerKey(store, day);
  const failAt = (failedKey: string) => dataWith({
    put: ((key, value, options) => {
      if (key === failedKey) return Promise.reject(new Error("interrupted write"));
      return env.DATA.put(key, value, options);
    }) as R2Bucket["put"],
  });

  await expect(archiveDay({ ...env, DATA: failAt(lastPart) }, store, day)).rejects.toThrow("interrupted write");
  expect(await env.DATA.head(part)).not.toBeNull();
  expect(await env.DATA.head(lastPart)).toBeNull();
  expect(await env.DATA.head(legacy)).toBeNull();
  expect(await env.DATA.head(marker)).toBeNull();

  await expect(archiveDay({ ...env, DATA: failAt(marker) }, store, day)).rejects.toThrow("interrupted write");
  expect(await env.DATA.head(lastPart)).not.toBeNull();
  expect(await env.DATA.head(legacy)).not.toBeNull();
  expect(await env.DATA.head(marker)).toBeNull();

  const db = { prepare: () => { throw new Error("archive rows already exported"); } } as unknown as D1Database;
  await expect(archiveDay({ ...env, DB: db }, store, day)).resolves.toEqual({ parts: 2, rows: 5_001 });
  expect(await (await env.DATA.get(marker))?.json()).toEqual({ store, day, parts: 2, rows: 5_001 });
});
