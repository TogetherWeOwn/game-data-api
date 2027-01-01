import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { countD1Usage } from "../src/d1-usage";
import {
  archiveDay,
  archiveMarkerKey,
  archivePrefix,
  checkArchiveCoverage,
  listArchiveRepairs,
} from "../src/prices/archive";
import { DAY_MS, HOUR_MS, utcDay } from "../src/prices/engine";
import { refreshListingEntry } from "../src/prices/listing";
import { applyOffers } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import { runScheduler } from "../src/prices/scheduler";
import type { PriceArchiveMessage } from "../src/prices/types";
import { eaAdapter, eaDetailRequest } from "../src/stores/ea";
import { archivedText } from "./archived-text";

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const day = "2026-12-24";
const at = Date.parse(`${day}T12:00:00Z`);

function keys(store: string, date = day) {
  const prefix = archivePrefix(store, date);
  const part = `${prefix}part-00000.ndjson`;
  const markers = [`${prefix}_complete.json`, archiveMarkerKey(store, date)];
  return {
    part,
    markers,
    versions: () =>
      Promise.all([part, ...markers].map(async (key) => (await env.DATA.head(key))!.version)),
  };
}

async function archivedRows(part: string) {
  return (await archivedText(part))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

const queue = { send: vi.fn(async () => {}), sendBatch: vi.fn(async () => {}) } as unknown as Queue;
const local = { ...env, REFRESH_QUEUE: queue, PRICE_ALERT_QUEUE: queue, STEAM_NEWS_QUEUE: queue };

it.each([
  { store: "ordinary", history: 100, rows: 2 },
  { store: "empty-day", history: 100, rows: 0 },
  { store: "large", history: 20_000, rows: 2 },
])("reads only the archived UTC day for $store", async ({ store, history, rows }) => {
  const start = Date.parse(`${day}T00:00:00Z`);
  const end = start + DAY_MS;
  await env.DB.prepare(
    `WITH RECURSIVE products(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM products WHERE id < ?1)
     INSERT INTO game_price_snapshot
       (store, product_id, region, observed_at, status, state_key, source_route, fetch_step, api_sellable, source_ref)
     SELECT ?2, CAST(id AS TEXT), 'us',
       CASE WHEN id <= ?3 THEN CASE id WHEN 1 THEN ?4 ELSE ?5 - 1 END
            WHEN id % 2 = 0 THEN ?4 - 1 ELSE ?5 END,
       'no_price', 'test', 'store_api', 'direct', 1, 'test' FROM products
     UNION ALL SELECT 'other', ?2, 'us', ?4, 'no_price', 'test', 'store_api', 'direct', 1, 'test'`,
  )
    .bind(history, store, rows, start, end)
    .run();

  const key = archiveMarkerKey(store, day);
  const totals = { parts: rows ? 1 : 0, rows };
  await env.DATA.put(key, JSON.stringify(totals));
  const { db, usage } = countD1Usage(env.DB);
  const prepare = vi.spyOn(db, "prepare");
  expect(await archiveDay({ ...local, DB: db }, store, day)).toEqual(totals);
  // D1 can read one extra entry at the end of the range.
  expect.soft(usage().d1_rows_read).toBeLessThanOrEqual(rows + 1);
  const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${prepare.mock.calls[0][0]}`)
    .bind(store, start, end)
    .all<{ detail: string }>();
  expect(plan.results[0].detail).toMatch(
    /COVERING INDEX .* \(store=\? AND observed_at>\? AND observed_at<\?\)/,
  );

  if (rows) {
    await env.DATA.put(key, JSON.stringify({ ...totals, rows: rows - 1 }));
    expect(await checkArchiveCoverage(local, store, day, "refresh")).toBeNull();
    expect(await env.DATA.head(key)).toBeNull();
  }
});

function setToday(now: number) {
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  onTestFinished(() => {
    clock.mockRestore();
  });
}

function refresh(fetchedAt: number, price: number, readAt?: Record<string, number>) {
  return applyOffers(local, steamAdapter, {
    region: "us",
    checkKey: `bucket:archive-${utcDay(fetchedAt)}`,
    offers: (readAt ? Object.keys(readAt) : ["100"]).map((productId) => ({
      productId,
      status: "priced",
      currency: "USD",
      initialMinor: price,
      finalMinor: price,
      discountPercent: 0,
    })),
    unconfirmedIds: [],
    rawResponses: [],
    bodyHash: String(fetchedAt),
    fetchedAt,
    readAt,
  });
}

it.each([
  { move: "within a day", earlier: 1767312000500 },
  { move: "across midnight", earlier: 1767311999500 },
])("republishes a snapshot moved $move", async ({ earlier }) => {
  const later = 1767312001000;
  setToday(later + 1);
  const from = utcDay(later);
  const to = utcDay(earlier);
  const days = new Set([from, to]);
  await refresh(later, 1999);
  for (const date of days) await archiveDay(local, "steam", date);

  await refresh(earlier, 1999);
  expect(await env.DB.prepare("SELECT observed_at FROM game_price_snapshot").first()).toEqual({
    observed_at: earlier,
  });
  for (const date of days) {
    for (const marker of keys("steam", date).markers)
      expect(await env.DATA.head(marker)).toBeNull();
  }
  expect((await listArchiveRepairs(local)).get("steam")).toEqual(days);
  if (from !== to) {
    expect(await archiveDay(local, "steam", from)).toEqual({ parts: 0, rows: 0 });
    expect(await env.DATA.head(keys("steam", from).part)).toBeNull();
  }
  expect(await archiveDay(local, "steam", to)).toEqual({ parts: 1, rows: 1 });
  expect(await archivedRows(keys("steam", to).part)).toMatchObject([{ observed_at: earlier }]);
  expect((await listArchiveRepairs(local)).has("steam")).toBe(false);
});

it("withdraws a publication when another move preserves the row count", async () => {
  setToday(at + 1);
  const { markers, part } = keys("steam");
  await refresh(at, 1999);
  await refresh(at - 1, 1999);
  const DATA = beforePut(async (name) => {
    if (name === markers[1]) await refresh(at - 2, 1999);
  });
  await expect(archiveDay({ ...local, DATA }, "steam", day)).rejects.toThrow("Archive changed");
  for (const marker of markers) expect(await env.DATA.head(marker)).toBeNull();
  expect(await archiveDay(local, "steam", day)).toEqual({ parts: 1, rows: 1 });
  expect(await archivedRows(part)).toMatchObject([{ observed_at: at - 2 }]);
});

it("reopens today's archive on a second price change and leaves a replay intact", async () => {
  const first = Date.parse("2026-12-26T12:00:00Z");
  const today = utcDay(first);
  setToday(first + 60_001);
  const { part, markers, versions } = keys("steam", today);
  expect((await refresh(first, 1999)).changes).toBe(1);
  expect(await archiveDay(local, "steam", today)).toEqual({ parts: 1, rows: 1 });
  const original = await archivedText(part);

  const second = () => refresh(first + 60_000, 999);
  expect((await second()).changes).toBe(1);
  for (const key of markers) expect.soft(await env.DATA.head(key)).toBeNull();
  expect(await archivedText(part)).toBe(original);
  expect(await archiveDay(local, "steam", today)).toEqual({ parts: 1, rows: 2 });
  expect(await archivedRows(part)).toMatchObject([
    { observed_at: first, final_minor: 1999 },
    { observed_at: first + 60_000, final_minor: 999 },
  ]);
  const published = await versions();
  expect((await second()).changes).toBe(0);
  expect((await refresh(first + 60_001, 999)).changes).toBe(0);
  expect(await versions()).toEqual(published);
});

it("bounds marker reads and skips snapshot counts for an unarchived day", async () => {
  const start = Date.parse("2026-12-29T12:00:00Z");
  setToday(start + 2);
  const get = vi.spyOn(local.DATA, "get");
  const prepare = vi.spyOn(local.DB, "prepare");
  onTestFinished(() => {
    get.mockRestore();
    prepare.mockRestore();
  });
  const times = Object.fromEntries(
    Array.from({ length: 3001 }, (_, i) => [String(1000 + i), start + (i % 3)]),
  );
  expect((await refresh(start, 999, times)).changes).toBe(3001);
  expect(get.mock.calls.length).toBeLessThanOrEqual(2);
  expect(prepare).not.toHaveBeenCalledWith(
    expect.stringMatching(/SELECT COUNT\(\*\).*FROM game_price_snapshot/i),
  );
});

it("checks both UTC days when a refresh crosses midnight", async () => {
  const midnight = Date.parse("2026-12-28T00:00:00Z");
  setToday(midnight + 1);
  const days = [utcDay(midnight - 1), utcDay(midnight)];
  for (const date of days) await archiveDay(local, "steam", date);
  const times = { "10": midnight - 1, "20": midnight, "30": midnight + 1 };
  expect((await refresh(midnight - 1, 999, times)).changes).toBe(3);
  for (const date of days) {
    for (const key of keys("steam", date).markers) expect.soft(await env.DATA.head(key)).toBeNull();
  }
});

async function scheduleOlderDays(now: number) {
  const oldest = utcDay(now - 7 * DAY_MS);
  const archives: PriceArchiveMessage[] = [];
  const refresh = {
    send: queue.send,
    async sendBatch(batch: { body: PriceArchiveMessage }[]) {
      for (const { body } of batch) {
        if (body.kind === "price.archive" && body.day < oldest) archives.push(body);
      }
    },
  } as unknown as Queue;
  await runScheduler({ ...local, REFRESH_QUEUE: refresh }, now);
  return archives;
}

function read(time: number, amount: string, discountPercentage: number) {
  const entry = eaDetailRequest("series/game", { code: "us", currency: "USD" });
  const full = {
    displayTotal: "$19.99",
    displayTotalWithDiscount: "$19.99",
    discountPercentage: 0,
    currency: "USD",
  };
  const editions = ["a", "b", "c", "d", "e"].map((slug) => ({
    slug,
    price: slug === "a" ? { ...full, displayTotalWithDiscount: amount, discountPercentage } : full,
  }));
  return refreshListingEntry(
    local,
    eaAdapter,
    { kind: "price.detail", store: "ea", region: "us", entry, sweepAt: at },
    async () =>
      Response.json({
        slug: "game",
        name: "Game",
        platformDetails: [{ slug: "EA-APP", editions }],
      }),
    () => time,
  );
}

async function seedRefusal(now = at + DAY_MS) {
  expect((await read(at, "$19.99", 0)).changes).toBe(5);
  expect(await read(at + 120_000, "$0.00", 0)).toMatchObject({ changes: 0, rejected: 1 });
  setToday(now);
}

const late = () => read(at + 60_000, "$4.99", 75);

function beforePut(intercept: (key: string) => Promise<void>) {
  return new Proxy(env.DATA, {
    get(target, key: keyof R2Bucket) {
      if (key === "put") {
        return (async (name, value, options) => {
          await intercept(name);
          return target.put(name, value, options);
        }) as R2Bucket["put"];
      }
      return target[key].bind(target);
    },
  });
}

it.each(["archive job", "scheduler"])(
  "keeps the repaired index when a legacy promotion from the %s resumes",
  async (source) => {
    const store = "steam";
    const now = at + 2 * DAY_MS;
    const { markers, part } = keys(store);
    const [legacy, indexed] = markers;
    const repair = `prices/archive-repairs/${day}/${store}/2`;
    const repaired = { store, day, parts: 1, rows: 2 };
    setToday(now);
    expect((await refresh(at, 1999)).changes).toBe(1);
    expect(await archiveDay(local, store, day)).toEqual({ parts: 1, rows: 1 });
    await env.DATA.delete(indexed);

    let repairedVersion: string | undefined;
    const repairBeforePromotion = async () => {
      expect((await refresh(at + 60_000, 999)).changes).toBe(1);
      expect(await env.DATA.head(repair)).not.toBeNull();
      expect(await archiveDay(local, store, day)).toEqual({ parts: 1, rows: 2 });
      await scheduleOlderDays(now + HOUR_MS);
      expect(await env.DATA.head(repair)).toBeNull();
      repairedVersion = (await env.DATA.head(indexed))?.version;
    };
    const DATA = new Proxy(env.DATA, {
      get(target, key: keyof R2Bucket) {
        if (source === "scheduler" && key === "head") {
          return async (name: string) => {
            const result = await target.head(name);
            if (name === legacy && !repairedVersion) await repairBeforePromotion();
            return result;
          };
        }
        if (source === "archive job" && key === "get") {
          return async (name: string) => {
            const result = await target.get(name);
            if (name === indexed && !repairedVersion) await repairBeforePromotion();
            return result;
          };
        }
        return target[key].bind(target);
      },
    });

    if (source === "scheduler") {
      await runScheduler({ ...local, DATA }, now);
    } else {
      expect.soft(await archiveDay({ ...local, DATA }, store, day)).toEqual({ parts: 1, rows: 2 });
    }

    expect(repairedVersion).toBeDefined();
    expect.soft(await (await env.DATA.get(indexed))?.json()).toEqual(repaired);
    expect(await env.DATA.head(indexed)).toMatchObject({ version: repairedVersion });
    expect(await archivedRows(part)).toMatchObject([{ final_minor: 1999 }, { final_minor: 999 }]);
  },
);

it.each(["archive job", "scheduler"])(
  "checks D1 before the %s promotes a legacy marker read during a refresh",
  async (source) => {
    const store = "steam";
    const now = at + 2 * DAY_MS;
    const { markers } = keys(store);
    const [legacy, indexed] = markers;
    setToday(now);
    expect((await refresh(at, 1999)).changes).toBe(1);
    expect(await archiveDay(local, store, day)).toEqual({ parts: 1, rows: 1 });
    await env.DATA.delete(indexed);

    let refreshed = false;
    const put = vi.fn(env.DATA.put.bind(env.DATA));
    const DATA = new Proxy(env.DATA, {
      get(target, key: keyof R2Bucket) {
        if (key === "put") return put;
        if (key === "get") {
          return async (name: string) => {
            const marker = await target.get(name);
            if (name === legacy && marker && !refreshed) {
              refreshed = true;
              expect((await refresh(at + 60_000, 999)).changes).toBe(1);
            }
            return marker;
          };
        }
        return target[key].bind(target);
      },
    });

    if (source === "scheduler") {
      await runScheduler({ ...local, DATA }, now);
      for (const key of markers) expect.soft(await env.DATA.head(key)).toBeNull();
    } else {
      expect.soft(await archiveDay({ ...local, DATA }, store, day)).toEqual({ parts: 1, rows: 2 });
    }

    expect(refreshed).toBe(true);
    const indexRows = put.mock.calls
      .filter(([key]) => key === indexed)
      .map(([, value]) => JSON.parse(value as string).rows);
    expect(indexRows).toEqual(source === "scheduler" ? [] : [2]);
  },
);

it.each(["archive job", "scheduler"])(
  "withdraws the %s promotion when a refresh adds a row during its index PUT",
  async (source) => {
    const store = "steam";
    const now = at + 2 * DAY_MS;
    const { markers, part } = keys(store);
    const [, indexed] = markers;
    const repair = `prices/archive-repairs/${day}/${store}/2`;
    setToday(now);
    expect((await refresh(at, 1999)).changes).toBe(1);
    expect(await archiveDay(local, store, day)).toEqual({ parts: 1, rows: 1 });
    await env.DATA.delete(indexed);

    let refreshed = false;
    let lease: { leased_until: number } | null = null;
    const DATA = beforePut(async (key) => {
      if (key !== indexed || refreshed) return;
      refreshed = true;
      lease = await env.DB.prepare("SELECT leased_until FROM job_lease WHERE name = ?1")
        .bind(`archive:publish:${store}:${day}`)
        .first<{ leased_until: number }>();
      expect((await refresh(at + 60_000, 999)).changes).toBe(1);
      expect(await env.DATA.head(repair)).not.toBeNull();
    });

    if (source === "scheduler") {
      await runScheduler({ ...local, DATA }, now);
      for (const key of markers) expect.soft(await env.DATA.head(key)).toBeNull();
    } else {
      expect.soft(await archiveDay({ ...local, DATA }, store, day)).toEqual({ parts: 1, rows: 2 });
      expect.soft(await (await env.DATA.get(indexed))?.json()).toMatchObject({ rows: 2 });
    }

    expect(refreshed).toBe(true);
    expect.soft(lease).toMatchObject({ leased_until: expect.any(Number) });
    expect(await archiveDay(local, store, day)).toEqual({ parts: 1, rows: 2 });
    for (const key of markers) {
      expect(await (await env.DATA.get(key))?.json()).toMatchObject({ rows: 2 });
    }
    expect(await archivedRows(part)).toMatchObject([{ final_minor: 1999 }, { final_minor: 999 }]);
  },
);

it("preserves an older repair when the scheduler sees a marker before final validation", async () => {
  const store = "steam";
  const now = at + 10 * DAY_MS;
  const { markers, part } = keys(store);
  const [legacy, indexed] = markers;
  const repair = `prices/archive-repairs/${day}/${store}/2`;
  const nextRepair = `prices/archive-repairs/${day}/${store}/3`;
  const message = { kind: "price.archive", store, day };
  setToday(now);
  expect((await refresh(at, 1999)).changes).toBe(1);
  expect(await archiveDay(local, store, day)).toEqual({ parts: 1, rows: 1 });
  expect((await refresh(at + 60_000, 999)).changes).toBe(1);
  expect(await env.DATA.head(repair)).not.toBeNull();

  const put = env.DATA.put.bind(env.DATA);
  let sawIndexed = false;
  const pause = vi.spyOn(env.DATA, "put").mockImplementation((async (key, value, options) => {
    if (key === legacy) {
      for (const marker of markers) expect(await env.DATA.head(marker)).toBeNull();
      expect((await refresh(at + 120_000, 499)).changes).toBe(1);
      expect(await env.DATA.head(nextRepair)).toBeNull();
    }
    const written = await put(key, value, options);
    if (key === indexed) {
      sawIndexed = true;
      expect(await (await env.DATA.get(indexed))?.json()).toMatchObject({ rows: 2 });
      await scheduleOlderDays(now);
    }
    return written;
  }) as R2Bucket["put"]);
  try {
    await expect(archiveDay(local, store, day)).rejects.toThrow("Archive changed");
  } finally {
    pause.mockRestore();
  }

  expect(sawIndexed).toBe(true);
  for (const marker of markers) expect(await env.DATA.head(marker)).toBeNull();
  expect.soft(await env.DATA.head(repair)).not.toBeNull();
  expect(await scheduleOlderDays(now + 2 * HOUR_MS)).toEqual([message]);
  expect(await archiveDay(local, store, day)).toEqual({ parts: 1, rows: 3 });
  expect(await archivedRows(part)).toMatchObject([
    { final_minor: 1999 },
    { final_minor: 999 },
    { final_minor: 499 },
  ]);
  expect(await scheduleOlderDays(now + 4 * HOUR_MS)).toEqual([]);
  expect(await env.DATA.head(repair)).toBeNull();
});

it("keeps replacement markers when a refresh resumes after the scheduler retires its repair", async () => {
  const store = "steam";
  const now = at + 10 * DAY_MS;
  const { part, markers } = keys(store);
  const repair = `prices/archive-repairs/${day}/${store}/2`;
  const replacement = { store, day, parts: 1, rows: 2 };
  const markerVersions = () =>
    Promise.all(markers.map(async (key) => (await env.DATA.head(key))?.version ?? null));
  setToday(now);
  expect((await refresh(at, 1999)).changes).toBe(1);
  expect(await archiveDay(local, store, day)).toEqual({ parts: 1, rows: 1 });

  const put = env.DATA.put.bind(env.DATA);
  let publishedVersions: (string | null)[] = [];
  const pause = vi.spyOn(env.DATA, "put").mockImplementation((async (key, value, options) => {
    const written = await put(key, value, options);
    if (key !== repair) return written;
    pause.mockRestore();
    // Let the archive job and the next scheduler tick finish before the refresh sees the PUT finish.
    expect(await scheduleOlderDays(now)).toEqual([{ kind: "price.archive", store, day }]);
    expect(await archiveDay(local, store, day)).toEqual({ parts: 1, rows: 2 });
    expect(await scheduleOlderDays(now + HOUR_MS)).toEqual([]);
    expect(await env.DATA.head(repair)).toBeNull();
    for (const marker of markers) {
      expect(await (await env.DATA.get(marker))?.json()).toEqual(replacement);
    }
    publishedVersions = await markerVersions();
    return written;
  }) as R2Bucket["put"]);
  try {
    expect((await refresh(at + 60_000, 999)).changes).toBe(1);
  } finally {
    pause.mockRestore();
  }

  expect(publishedVersions).toHaveLength(markers.length);
  expect(await markerVersions()).toEqual(publishedVersions);
  expect(await env.DATA.head(repair)).toBeNull();
  expect(await archivedRows(part)).toMatchObject([
    { observed_at: at, final_minor: 1999 },
    { observed_at: at + 60_000, final_minor: 999 },
  ]);
});

it("keeps a stale publisher from overwriting the parts of a complete archive", async () => {
  const store = "steam";
  const { part, markers } = keys(store);
  const add = (id: string) =>
    env.DB.prepare(
      `INSERT INTO game_price_snapshot
       (store, product_id, region, observed_at, status, state_key, source_route, fetch_step, api_sellable, source_ref)
       VALUES ('steam', ?1, 'us', ?2, 'no_price', 'test', 'store_api', 'direct', 1, 'test')`,
    )
      .bind(id, at)
      .run();
  await add("20");

  const staleAtPart = Promise.withResolvers<void>();
  const resumeStale = Promise.withResolvers<void>();
  const stale = archiveDay(
    {
      ...local,
      DATA: beforePut(async (key) => {
        if (key !== part) return;
        staleAtPart.resolve();
        await resumeStale.promise;
      }),
    },
    store,
    day,
  ).catch((error: unknown) => error);

  let overlap: unknown;
  try {
    await staleAtPart.promise;
    await add("10");
    overlap = await archiveDay(
      {
        ...local,
        DATA: beforePut(async (key) => {
          if (key !== markers[0]) return;
          // On the old code the fresh parts are already written. Let the stale writer
          // replace them and finish its cleanup just before the fresh markers go up.
          resumeStale.resolve();
          await stale;
        }),
      },
      store,
      day,
    ).catch((error: unknown) => error);
  } finally {
    resumeStale.resolve();
    await stale;
  }

  expect(await stale).toMatchObject({ message: expect.stringContaining("Archive changed") });
  expect(await archiveDay(local, store, day)).toEqual({ parts: 1, rows: 2 });
  for (const key of markers) {
    expect(await (await env.DATA.get(key))?.json()).toEqual({ store, day, parts: 1, rows: 2 });
  }
  expect((await archivedRows(part)).map((row) => row.product_id)).toEqual(["10", "20"]);
  expect(overlap).toMatchObject({
    message: expect.stringContaining("Archive publication in progress"),
  });
});

it.each([
  { before: "legacy", fault: null },
  { before: "indexed", fault: null },
  { before: "legacy", fault: "index" },
  { before: "legacy", fault: "count" },
  { before: "legacy", fault: "repair" },
])("retries a late insert before the $before PUT with fault $fault", async ({ before, fault }) => {
  const { part, markers } = keys("ea");
  const [legacy, indexed] = markers;
  const repair = `prices/archive-repairs/${day}/ea/6`;
  await seedRefusal();
  const pauseAt = before === "legacy" ? legacy : indexed;
  const DATA = beforePut(async (name) => {
    if (name === pauseAt) {
      expect(await archivedRows(part)).toHaveLength(5);
      expect(await env.DATA.head(indexed)).toBeNull();
      expect(Boolean(await env.DATA.head(legacy))).toBe(pauseAt === indexed);
      expect((await late()).changes).toBe(1);
    }
    if (name === indexed && fault === "index") throw new Error("index unavailable");
    if (name === repair && fault === "repair") throw new Error("repair unavailable");
  });
  const DB = {
    prepare(sql: string) {
      if (fault === "count" && sql.includes("COUNT(*)")) throw new Error("count unavailable");
      return env.DB.prepare(sql);
    },
  } as D1Database;

  await expect(archiveDay({ ...local, DATA, DB }, "ea", day)).rejects.toThrow(
    fault ? `${fault} unavailable` : "Archive changed",
  );
  const partial = await archivedRows(part);
  expect(partial).toHaveLength(5);
  expect(partial).not.toContainEqual(expect.objectContaining({ observed_at: at + 60_000 }));
  if (fault === "repair") {
    for (const key of markers) {
      expect(await (await env.DATA.get(key))?.json()).toMatchObject({ rows: 5 });
    }
    expect(await env.DATA.head(repair)).toBeNull();
    expect(await archiveDay(local, "ea", day)).toEqual({ parts: 1, rows: 6 });
    return;
  }
  await expectReopenedArchive();
});

it("reschedules a sixth snapshot after a lost archive retry on the last eligible day", async () => {
  const now = Date.parse("2026-12-31T23:07:00Z");
  const job = { kind: "price.archive", store: "ea", day };
  const { part, markers } = keys(job.store);
  const repair = `prices/archive-repairs/${day}/${job.store}/6`;
  await seedRefusal(now);

  const sendBatch = vi.fn<(batch: { body: unknown }[]) => Promise<void>>(async () => {});
  await runScheduler({ ...local, REFRESH_QUEUE: { ...queue, sendBatch } as unknown as Queue }, now);
  expect(sendBatch.mock.calls.flatMap(([batch]) => batch.map(({ body }) => body))).toContainEqual(
    job,
  );

  const DATA = beforePut(async (name) => {
    if (name !== markers[0]) return;
    expect(await archivedRows(part)).toHaveLength(5);
    for (const key of markers) expect(await env.DATA.head(key)).toBeNull();
    expect((await late()).changes).toBe(1);
  });
  await expect(archiveDay({ ...local, DATA }, job.store, job.day)).rejects.toThrow(
    "Archive changed",
  );
  for (const key of markers) expect(await env.DATA.head(key)).toBeNull();
  expect(await archivedRows(part)).toHaveLength(5);

  // Drop the failed job's retry. Two hours later its enqueue lease and the lookback have expired.
  const scheduled = await scheduleOlderDays(now + 2 * HOUR_MS);
  expect(scheduled).toEqual([job]);
  expect(await env.DATA.head(repair)).not.toBeNull();
  expect(await archiveDay(local, scheduled[0].store, scheduled[0].day)).toEqual({
    parts: 1,
    rows: 6,
  });
  for (const key of markers)
    expect(await (await env.DATA.get(key))?.json()).toMatchObject({ rows: 6 });
  const rows = await archivedRows(part);
  expect(rows).toHaveLength(6);
  expect(rows).toContainEqual(
    expect.objectContaining({ observed_at: at + 60_000, final_minor: 499 }),
  );
});

it.each([1, 10])(
  "exports a refusal filled %i days late, including after a lost repair job",
  async (days) => {
    const { part } = keys("ea");
    const now = at + days * DAY_MS;
    await seedRefusal(now);
    expect(await archiveDay(local, "ea", day)).toEqual({ parts: 1, rows: 5 });
    const before = await archivedText(part);
    expect(before.trim().split("\n")).toHaveLength(5);
    expect((await late()).changes).toBe(1);
    expect(await archivedText(part)).toBe(before);
    await expectReopenedArchive(days > 7 ? now : undefined);
  },
);

async function expectReopenedArchive(now?: number) {
  const { part, markers, versions } = keys("ea");
  for (const key of markers) expect.soft(await env.DATA.head(key)).toBeNull();
  const { results } = await env.DB.prepare(
    "SELECT * FROM game_price_snapshot WHERE store = 'ea' ORDER BY product_id, region, observed_at",
  ).all();
  expect(results).toHaveLength(6);
  expect(results[1]).toMatchObject({
    product_id: "series/game:a",
    observed_at: at + 60_000,
    final_minor: 499,
  });

  expect((await late()).changes).toBe(0);
  if (now !== undefined) {
    const repair = { kind: "price.archive", store: "ea", day };
    expect(await scheduleOlderDays(now)).toEqual([repair]);
    // Discard the queue between ticks and let the archive lease expire.
    expect(await scheduleOlderDays(now + HOUR_MS)).toEqual([]);
    const retry = await scheduleOlderDays(now + 2 * HOUR_MS);
    expect(retry).toEqual([repair]);
  }
  const totals = await archiveDay(local, "ea", day);
  expect.soft(totals).toEqual({ parts: 1, rows: 6 });
  for (const key of markers) {
    expect
      .soft(await (await env.DATA.get(key))?.json())
      .toEqual({ store: "ea", day, parts: 1, rows: 6 });
  }
  expect(await archivedRows(part)).toEqual(results);

  const published = await versions();
  expect((await late()).changes).toBe(0);
  expect(await archiveDay(local, "ea", day)).toEqual(totals);
  if (now !== undefined) expect(await scheduleOlderDays(now + 4 * HOUR_MS)).toEqual([]);
  expect(await versions()).toEqual(published);
}

it("retries an interrupted backfill at the same timestamp without dropping the original price", async () => {
  const store = "steam";
  const { part, markers } = keys(store);
  const add = (id: string, value: number) =>
    env.DB.prepare(
      `INSERT INTO game_price_snapshot
      (store, product_id, region, observed_at, status, currency, initial_minor, final_minor, discount_percent,
       state_key, source_route, fetch_step, api_sellable, source_ref)
     VALUES ('steam', ?1, 'us', ?2, 'priced', 'USD', ?3, ?3, 0, ?1, 'store_api', 'direct', 1, 'test')`,
    )
      .bind(id, at, value)
      .run();
  await add("20", 1999);
  expect(await archiveDay(local, store, day)).toEqual({ parts: 1, rows: 1 });
  const original = await archivedText(part);
  await add("10", 499);

  const interrupted = beforePut(async (name) => {
    if (name === part) throw new Error("interrupted part");
  });
  await expect(archiveDay({ ...local, DATA: interrupted }, store, day)).rejects.toThrow(
    "interrupted part",
  );
  for (const key of markers) expect(await env.DATA.head(key)).toBeNull();
  expect(await archivedText(part)).toBe(original);

  expect(await archiveDay(local, store, day)).toEqual({ parts: 1, rows: 2 });
  expect(await archivedRows(part)).toMatchObject([
    { product_id: "10", observed_at: at, final_minor: 499 },
    { product_id: "20", observed_at: at, final_minor: 1999 },
  ]);
});

it("keeps an older plain-text archive when D1 has less history", async () => {
  const store = "gog";
  const { part, markers } = keys(store);
  const totals = { parts: 1, rows: 1 };
  const body = JSON.stringify({ store, day, ...totals });
  const original =
    JSON.stringify({ store, product_id: "42", region: "us", observed_at: at }) + "\n";
  await env.DATA.put(part, original);
  for (const key of markers) await env.DATA.put(key, body);
  expect(await archiveDay(local, store, day)).toEqual(totals);
  expect(await (await env.DATA.get(part))!.text()).toBe(original);
});

it("bounds repair work per tick and retires requests covered by larger archives", async () => {
  const now = at + 20 * DAY_MS;
  const store = "xbox";
  const days = Array.from({ length: 9 }, (_, i) => utcDay(at - (20 - i) * DAY_MS));
  const pending = (day: string) => `prices/archive-repairs/${day}/${store}/1`;
  await Promise.all(days.map((day) => env.DATA.put(pending(day), "")));
  const first = await scheduleOlderDays(now);
  expect(first.map(({ day }) => day)).toEqual(days.slice(0, 8));

  // Another worker published more history than is now available in D1.
  for (const { day } of first) {
    const body = JSON.stringify({ store, day, parts: 1, rows: 2 });
    await env.DATA.put(archiveMarkerKey(store, day), body);
  }
  expect(await scheduleOlderDays(now + 2 * HOUR_MS)).toEqual([]);
  for (const { day } of first) expect(await env.DATA.head(pending(day))).toBeNull();
  expect(await scheduleOlderDays(now + 3 * HOUR_MS)).toEqual([
    { kind: "price.archive", store, day: days[8] },
  ]);
});

it.each([
  { addSixth: true, expectedRows: 6 },
  { addSixth: false, expectedRows: 5 },
])(
  "reschedules and retires a repair after a failed count and lost retry (addSixth=$addSixth)",
  async ({ addSixth, expectedRows }) => {
    const now = Date.parse("2026-12-31T23:07:00Z");
    const job = { kind: "price.archive", store: "ea", day };
    const { part, markers } = keys(job.store);
    const repair = `prices/archive-repairs/${day}/${job.store}/5`;
    await seedRefusal(now);

    const DATA = beforePut(async (name) => {
      if (name !== markers[0] || !addSixth) return;
      expect((await late()).changes).toBe(1);
    });
    const DB = {
      prepare(sql: string) {
        if (sql.includes("COUNT(*)")) throw new Error("count unavailable");
        return env.DB.prepare(sql);
      },
    } as D1Database;

    await expect(archiveDay({ ...local, DATA, DB }, job.store, job.day)).rejects.toThrow(
      "count unavailable",
    );
    for (const key of markers) expect(await env.DATA.head(key)).toBeNull();
    expect(await env.DATA.head(repair)).not.toBeNull();

    // Drop the failed job's retry; two hours later the lookback has expired, yet repair rediscovers it.
    const scheduled = await scheduleOlderDays(now + 2 * HOUR_MS);
    expect(scheduled).toEqual([job]);
    expect(await archiveDay(local, scheduled[0].store, scheduled[0].day)).toEqual({
      parts: 1,
      rows: expectedRows,
    });
    for (const key of markers)
      expect(await (await env.DATA.get(key))?.json()).toMatchObject({ rows: expectedRows });
    expect(await archivedRows(part)).toHaveLength(expectedRows);

    // Next tick retires the repair key cleanly without requeuing.
    expect(await scheduleOlderDays(now + 3 * HOUR_MS)).toEqual([]);
    expect(await env.DATA.head(repair)).toBeNull();
  },
);
