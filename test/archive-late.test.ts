import { env } from "cloudflare:workers";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { archiveDay, archiveMarkerKey, archivePrefix } from "../src/prices/archive";
import { DAY_MS } from "../src/prices/engine";
import { refreshListingEntry } from "../src/prices/listing";
import { eaAdapter, eaDetailRequest } from "../src/stores/ea";
import { archivedText } from "./archived-text";
import { migrate } from "./helpers";

beforeAll(migrate);

const day = "2026-12-24";
const at = Date.parse(`${day}T12:00:00Z`);

function keys(store: string) {
  const prefix = archivePrefix(store, day);
  return {
    part: `${prefix}part-00000.ndjson`,
    markers: [`${prefix}_complete.json`, archiveMarkerKey(store, day)],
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

it("exports an earlier price that fills a refusal after the day was archived", async () => {
  const { part, markers } = keys("ea");
  expect((await read(at, "$19.99", 0)).changes).toBe(5);
  expect(await read(at + 120_000, "$0.00", 0)).toMatchObject({ changes: 0, rejected: 1 });
  expect(await archiveDay(local, "ea", day)).toEqual({ parts: 1, rows: 5 });
  const before = await archivedText(part);
  expect(before.trim().split("\n")).toHaveLength(5);
  const clock = vi.spyOn(Date, "now").mockReturnValue(at + DAY_MS);
  onTestFinished(() => {
    clock.mockRestore();
  });
  const late = () => read(at + 60_000, "$4.99", 75);
  expect((await late()).changes).toBe(1);
  for (const key of markers) expect.soft(await env.DATA.head(key)).toBeNull();
  expect(await archivedText(part)).toBe(before);
  const { results } = await env.DB.prepare(
    "SELECT * FROM game_price_snapshot WHERE store = 'ea' ORDER BY product_id, region, observed_at",
  ).all();
  expect(results).toHaveLength(6);
  expect(results[1]).toMatchObject({
    product_id: "series/game:a",
    observed_at: at + 60_000,
    final_minor: 499,
  });

  const totals = await archiveDay(local, "ea", day);
  expect.soft(totals).toEqual({ parts: 1, rows: 6 });
  for (const key of markers) {
    expect
      .soft(await (await env.DATA.get(key))?.json())
      .toEqual({ store: "ea", day, parts: 1, rows: 6 });
  }
  expect(await archivedRows(part)).toEqual(results);

  const versions = () =>
    Promise.all([part, ...markers].map(async (key) => (await env.DATA.head(key))!.version));
  const published = await versions();
  expect((await late()).changes).toBe(0);
  expect(await archiveDay(local, "ea", day)).toEqual(totals);
  expect(await versions()).toEqual(published);
});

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

  const interrupted = new Proxy(env.DATA, {
    get(target, key: keyof R2Bucket) {
      if (key === "put") {
        return ((name, value, options) => {
          if (name === part) return Promise.reject(new Error("interrupted part"));
          return target.put(name, value, options);
        }) as R2Bucket["put"];
      }
      return target[key].bind(target);
    },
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
