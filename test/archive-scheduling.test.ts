import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vitest";
import { archiveDay, archiveMarkerKey, archivePrefix } from "../src/prices/archive";
import { ADAPTERS, DAY_MS, HOUR_MS, utcDay } from "../src/prices/engine";
import { runScheduler } from "../src/prices/scheduler";
import type { PriceArchiveMessage } from "../src/prices/types";
import { archivedText } from "./archived-text";

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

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
  await Promise.all(
    stores.flatMap((store) =>
      days.map((day) =>
        env.DATA.put(
          archiveMarkerKey(store, day),
          JSON.stringify({ store, day, parts: 0, rows: 0 }),
        ),
      ),
    ),
  );
  const list = vi.fn(env.DATA.list.bind(env.DATA));
  const get = vi.fn(env.DATA.get.bind(env.DATA));
  const head = vi.fn(env.DATA.head.bind(env.DATA));
  const archives: PriceArchiveMessage[] = [];
  const queue = {
    sendBatch: async (batch: { body: PriceArchiveMessage }[]) => {
      archives.push(
        ...batch.map(({ body }) => body).filter(({ kind }) => kind === "price.archive"),
      );
    },
  } as unknown as Queue;
  const scheduledEnv = { ...env, DATA: dataWith({ list, get, head }), REFRESH_QUEUE: queue };

  await runScheduler(scheduledEnv, now);
  expect(
    list.mock.calls.filter(([options]) => options?.prefix?.startsWith("history/")),
  ).toHaveLength(1);
  expect(get.mock.calls.filter(([key]) => key.startsWith("history/"))).toHaveLength(0);
  expect(head.mock.calls.filter(([key]) => key.startsWith("history/"))).toHaveLength(0);
  expect(archives).toEqual([]);

  list
    .mockImplementationOnce((options) => {
      expect(options?.prefix).toBe("ingest/");
      return env.DATA.list(options);
    })
    .mockRejectedValueOnce(new Error("LIST unavailable"));
  await runScheduler(scheduledEnv, now);
  expect(head).toHaveBeenCalledWith(archiveMarkerKey("steam", days[0]));
  expect(archives).toEqual([]);

  const [day, legacyDay] = days;
  await env.DATA.delete([archiveMarkerKey("steam", day), archiveMarkerKey("steam", legacyDay)]);
  await env.DATA.put(`${archivePrefix("steam", day)}part-00000.ndjson`, "partial\n");
  const legacy = `${archivePrefix("steam", legacyDay)}_complete.json`;
  const marker = "legacy marker with unreadable metadata";
  await env.DATA.put(legacy, marker);

  const archive = { kind: "price.archive", store: "steam", day };
  await runScheduler(scheduledEnv, now + HOUR_MS);
  expect(archives).toEqual([archive]);
  expect(await env.DATA.head(archiveMarkerKey("steam", legacyDay))).toBeNull();
  expect(await (await env.DATA.get(legacy))?.text()).toBe(marker);
  await runScheduler(scheduledEnv, now + 2 * HOUR_MS);
  expect(archives).toEqual([archive]);
  await runScheduler(scheduledEnv, now + 3 * HOUR_MS);
  expect(archives).toEqual([archive, archive]);
});

const failAt = (failedKey: string) =>
  dataWith({
    put: ((key, value, options) => {
      if (key === failedKey) return Promise.reject(new Error("interrupted write"));
      return env.DATA.put(key, value, options);
    }) as R2Bucket["put"],
  });

it.each([
  ["longer", "2026-12-10"],
  ["equal", "2026-12-11"],
  ["shorter", "2026-12-12"],
  ["unavailable", "2026-12-13"],
])("resumes marker publication when D1 history is %s", async (history, day) => {
  const store = "steam";
  const at = Date.parse(`${day}T12:00:00Z`);
  const prefix = archivePrefix(store, day);
  const part = `${prefix}part-00000.ndjson`;
  const legacy = `${prefix}_complete.json`;
  const indexed = archiveMarkerKey(store, day);
  const add = (time: number) =>
    env.DB.prepare(
      `INSERT INTO game_price_snapshot
       (store, product_id, region, observed_at, status, state_key, source_route, fetch_step, api_sellable, source_ref)
       VALUES ('steam', '1', 'us', ?1, 'no_price', 'test', 'store_api', 'direct', 1, 'test')`,
    )
      .bind(time)
      .run();
  await add(at);
  await expect(archiveDay({ ...env, DATA: failAt(indexed) }, store, day)).rejects.toThrow(
    "interrupted write",
  );
  expect(await env.DATA.head(indexed)).toBeNull();
  const original = (await env.DATA.head(part))!.version;
  const body = await (await env.DATA.get(legacy))!.text();

  if (history === "shorter") {
    await env.DB.prepare("DELETE FROM game_price_snapshot WHERE observed_at = ?").bind(at).run();
  }
  const late = history === "longer" || history === "unavailable";
  if (late) await add(at + 60_000);
  if (history === "unavailable") {
    const DB = {
      prepare(sql: string) {
        if (sql.includes("SELECT COUNT(*)")) throw new Error("D1 unavailable");
        return env.DB.prepare(sql);
      },
    } as D1Database;
    await expect(archiveDay({ ...env, DB }, store, day)).rejects.toThrow("D1 unavailable");
    expect(await env.DATA.head(indexed)).toBeNull();
    expect(await (await env.DATA.get(legacy))!.text()).toBe(body);
    expect((await env.DATA.head(part))!.version).toBe(original);
  }

  const rows = late ? 2 : 1;
  expect(await archiveDay(env, store, day)).toEqual({ parts: 1, rows });
  for (const key of [legacy, indexed]) {
    expect(await (await env.DATA.get(key))!.json()).toEqual({ store, day, parts: 1, rows });
  }
  const times = (await archivedText(part))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).observed_at);
  expect(times).toEqual(late ? [at, at + 60_000] : [at]);
  if (!late) expect((await env.DATA.head(part))!.version).toBe(original);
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
  )
    .bind(start)
    .run();
  const part = `${archivePrefix(store, day)}part-00000.ndjson`;
  const lastPart = `${archivePrefix(store, day)}part-00001.ndjson`;
  const legacy = `${archivePrefix(store, day)}_complete.json`;
  const marker = archiveMarkerKey(store, day);

  await expect(archiveDay({ ...env, DATA: failAt(lastPart) }, store, day)).rejects.toThrow(
    "interrupted write",
  );
  expect(await env.DATA.head(part)).not.toBeNull();
  expect(await env.DATA.head(lastPart)).toBeNull();
  expect(await env.DATA.head(legacy)).toBeNull();
  expect(await env.DATA.head(marker)).toBeNull();

  await expect(archiveDay({ ...env, DATA: failAt(marker) }, store, day)).rejects.toThrow(
    "interrupted write",
  );
  expect(await env.DATA.head(lastPart)).not.toBeNull();
  expect(await env.DATA.head(legacy)).not.toBeNull();
  expect(await env.DATA.head(marker)).toBeNull();
  const { results: rows } = await env.DB.prepare(
    "SELECT * FROM game_price_snapshot WHERE store = 'steam' AND observed_at = ?1 ORDER BY product_id",
  )
    .bind(start)
    .all();
  const text = (await archivedText(part)) + (await archivedText(lastPart));
  expect(text).toBe(rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  const stored = await env.DATA.head(part);
  expect(stored!.httpMetadata?.contentEncoding).toBe("gzip");
  expect(stored!.size).toBeLessThan(text.length / 10);

  const db = {
    prepare(sql: string) {
      if (sql.includes("SELECT * FROM game_price_snapshot"))
        throw new Error("archive rows already exported");
      return env.DB.prepare(sql);
    },
  } as D1Database;
  await expect(archiveDay({ ...env, DB: db }, store, day)).resolves.toEqual({
    parts: 2,
    rows: 5_001,
  });
  expect(await (await env.DATA.get(marker))?.json()).toEqual({ store, day, parts: 2, rows: 5_001 });
});

it("bounds promotion of legacy-only archives and visits every store before copying markers", async () => {
  const now = Date.parse("2027-01-12T01:07:00Z");
  const stores = Object.keys(ADAPTERS);
  const days = Array.from({ length: 7 }, (_, index) => utcDay(now - (index + 1) * DAY_MS));
  await Promise.all(
    stores.flatMap((store) =>
      days.map((day) =>
        env.DATA.put(
          `${archivePrefix(store, day)}_complete.json`,
          JSON.stringify({ store, day, parts: 0, rows: 0 }),
        ),
      ),
    ),
  );
  const head = vi.fn(env.DATA.head.bind(env.DATA));
  const get = vi.fn(env.DATA.get.bind(env.DATA));
  const put = vi.fn(env.DATA.put.bind(env.DATA));
  const sendBatch = vi.fn(async () => {});
  const scheduledEnv = {
    ...env,
    DATA: dataWith({ head, get, put }),
    REFRESH_QUEUE: { sendBatch } as unknown as Queue,
  };

  const first = await runScheduler(scheduledEnv, now);
  expect(first.map(({ store }) => store)).toEqual(stores);
  expect(first.every(({ archiveQueued }) => archiveQueued === 0)).toBe(true);
  expect(head.mock.calls.filter(([key]) => key.startsWith("history/"))).toHaveLength(
    stores.length * days.length + 8,
  );
  expect(get.mock.calls.filter(([key]) => key.startsWith("history/"))).toHaveLength(16);
  const archivePuts = () => put.mock.calls.filter(([key]) => key.startsWith("history/"));
  expect(archivePuts()).toHaveLength(8);
  expect(head.mock.invocationCallOrder[stores.length * days.length - 1]).toBeLessThan(
    put.mock.invocationCallOrder[put.mock.calls.findIndex(([key]) => key.startsWith("history/"))],
  );

  const second = await runScheduler(scheduledEnv, now + HOUR_MS);
  expect(second.every(({ archiveQueued }) => archiveQueued === 0)).toBe(true);
  expect(archivePuts()).toHaveLength(16);
  expect(new Set(archivePuts().map(([key]) => key)).size).toBe(16);
});

it("queues a later store and rejects with a sanitized diagnostic after a store fails", async () => {
  const now = Date.parse("2027-02-17T01:07:00Z");
  const day = utcDay(now - DAY_MS);
  const missing = `${archivePrefix("zoom", day)}_complete.json`;
  const head = vi.fn(async (key: string) => {
    if (key.startsWith("history/newegg/")) throw new Error("R2 operation failed: private content");
    return key === missing ? null : ({} as R2Object);
  });
  const sendBatch = vi
    .fn<(batch: { body: unknown }[]) => Promise<void>>()
    .mockResolvedValue(undefined);
  const errors = vi.spyOn(console, "error");
  try {
    const queue = { sendBatch } as unknown as Queue;
    await expect(
      runScheduler({ ...env, DATA: dataWith({ head }), REFRESH_QUEUE: queue }, now),
    ).rejects.toThrow("price scheduling failed for: newegg");
    expect(sendBatch.mock.calls.flatMap(([batch]) => batch.map(({ body }) => body))).toContainEqual(
      {
        kind: "price.archive",
        store: "zoom",
        day,
      },
    );
    const failures = errors.mock.calls
      .map(([entry]) => entry)
      .filter((entry) => entry.event === "price_schedule_failed");
    expect(failures).toEqual([
      { event: "price_schedule_failed", store: "newegg", error: "Error: R2 operation failed" },
    ]);
  } finally {
    errors.mockRestore();
  }
});
