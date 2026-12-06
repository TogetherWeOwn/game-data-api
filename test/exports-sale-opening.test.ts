import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { buildExport, EXPORT_JOB, latestExport } from "../src/exports/storage";
import { router, type WorkerEnv } from "../src/index";
import { DAY_MS, HOUR_MS } from "../src/prices/engine";
import { BASE, createAccount, migrate, type CreatedAccount } from "./helpers";

const GAME = "00000000-0000-4000-8000-0000000000a1";
const MINUTE = 60_000;
const EVENT = "steam-winter-2026";
let pro: CreatedAccount;
let opening = 0;
let endsAt = 0;
let sends: ReturnType<typeof vi.fn>;

beforeAll(async () => {
  await migrate();
  pro = await createAccount({ plan: "pro" });
  const event = await env.DB.prepare("SELECT starts_at, ends_at FROM price_sale_event WHERE id = ?1")
    .bind(EVENT).first<{ starts_at: number; ends_at: number }>();
  opening = event!.starts_at;
  endsAt = event!.ends_at;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata, merged_into)
      VALUES (?1, 'sale-game', 'Sale Game', 'sale game', 'igdb', '{}', NULL)`).bind(GAME),
    env.DB.prepare("INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', '100', ?1)").bind(GAME),
    env.DB.prepare("INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', '200', ?1)").bind(GAME),
    env.DB.prepare(`INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency,
      initial_minor, final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
      VALUES ('steam', '100', 'us', ?1, 'priced', 'USD', 2000, 2000, 0, 'previous', 'store_api', 'direct', 1, 'raw'),
             ('steam', '200', 'us', ?1, 'priced', 'USD', 2000, 2000, 0, 'previous', 'store_api', 'direct', 1, 'raw')`)
      .bind(opening - 9 * DAY_MS),
  ]);
});

afterEach(() => {
  vi.useRealTimers();
});

/** The drop for `product` landed at `at`, so a build that reads after `at` includes it. */
const drop = (product: string, at: number) => env.DB.prepare(`
  INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor,
    discount_percent, state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at)
  VALUES ('steam', ?1, 'us', 'priced', 'USD', 2000, 1000, 50, 'state', ?2, 'store_api', 'direct', 1, 'raw', ?2)
  ON CONFLICT (store, product_id, region) DO UPDATE SET changed_at = excluded.changed_at, final_minor = 1000
`).bind(product, at);

function at(time: number) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(time);
}

async function request(path: string, key = pro.key) {
  sends = vi.fn(async () => {});
  const workerEnv = { ...env, REFRESH_QUEUE: { send: sends } } as unknown as WorkerEnv;
  const response = await router.handle(new Request(BASE + path, { headers: { Authorization: `Bearer ${key}` } }),
    workerEnv, createExecutionContext());
  return { response, workerEnv };
}

async function resetPrices() {
  await env.DB.prepare("DELETE FROM job_lease WHERE name LIKE 'bulk.export.%'").run();
  await env.DATA.delete("exports/v1/latest/prices");
}

/** Plant a published snapshot as of `asOf` without going through the builder. */
async function plant(asOf: number, kind = "prices", id = crypto.randomUUID()) {
  await env.DATA.put(`exports/v1/files/${kind}/${id}.ndjson`, "");
  await env.DATA.put(`exports/v1/latest/${kind}`, "", {
    customMetadata: { id, asOf: String(asOf), rows: "0", bytes: "0" },
  });
  return id;
}

it("never hands out the pre-opening snapshot after the sale opens: the first export is built after opening", async () => {
  await resetPrices();
  await env.DB.batch([drop("100", opening - 2 * HOUR_MS)]);
  at(opening - 30 * MINUTE);
  expect(await buildExport(env, "prices", Date.now())).toMatchObject({ result: "published", rows: 1 });
  const pre = await request("/v1/exports/prices");
  expect(pre.response.status).toBe(200);
  expect(Date.parse((await pre.response.json<{ as_of: string }>()).as_of)).toBe(opening - 30 * MINUTE);

  await env.DB.batch([drop("200", opening + MINUTE)]);
  at(opening + 2 * MINUTE);
  const { response, workerEnv } = await request("/v1/exports/prices");
  expect(response.status).toBe(202);
  expect(response.headers.get("Retry-After")).toBe("30");
  expect(await response.json()).toEqual({ status: "preparing" });
  expect(sends).toHaveBeenCalledExactlyOnceWith({ kind: EXPORT_JOB, dataset: "prices" });

  expect(await buildExport(workerEnv, "prices", Date.now())).toMatchObject({ result: "published", rows: 2 });
  const ready = await request("/v1/exports/prices");
  expect(ready.response.status).toBe(200);
  expect(Date.parse((await ready.response.json<{ as_of: string }>()).as_of)).toBeGreaterThanOrEqual(opening);
});

/** Ask for the prices link at `now` with a snapshot planted as of `asOf`. */
async function serve(now: number, asOf: number) {
  await resetPrices();
  await plant(asOf);
  at(now);
  const { response } = await request("/v1/exports/prices");
  const body = await response.json<{ status: string; as_of?: string }>();
  return { status: response.status, asOf: body.as_of === undefined ? null : Date.parse(body.as_of), sent: sends.mock.calls.length };
}

it("serves a post-opening snapshot inside the floor without a build and rebuilds past it while serving", async () => {
  // The first 30 minutes: a build that ran before the opening reads landed is replaced after 10 minutes.
  const early = opening + 10_000;
  expect(await serve(opening + 5 * MINUTE, early)).toEqual({ status: 200, asOf: early, sent: 0 });
  expect(await serve(early + 10 * MINUTE - 1, early)).toEqual({ status: 200, asOf: early, sent: 0 });
  expect(await serve(early + 10 * MINUTE, early)).toEqual({ status: 200, asOf: early, sent: 1 });
  expect(await serve(opening + 30 * MINUTE - 1, opening + 21 * MINUTE)).toMatchObject({ status: 200, sent: 0 });
  expect(await serve(opening + 30 * MINUTE - 1, opening + 20 * MINUTE - 1)).toMatchObject({ status: 200, sent: 1 });

  // From 30 minutes to 12 hours the floor is one hour.
  const fresh = opening + 31 * MINUTE;
  expect(await serve(fresh + MINUTE, fresh)).toEqual({ status: 200, asOf: fresh, sent: 0 });
  expect(await serve(fresh + HOUR_MS - 1, fresh)).toEqual({ status: 200, asOf: fresh, sent: 0 });
  // At exactly one hour old it is refresh-eligible and still served during the rebuild.
  expect(await serve(fresh + HOUR_MS, fresh)).toEqual({ status: 200, asOf: fresh, sent: 1 });
  expect(await serve(opening + 5 * HOUR_MS, opening + 3 * HOUR_MS)).toEqual({ status: 200, asOf: opening + 3 * HOUR_MS, sent: 1 });
  // A snapshot taken exactly at the opening is not a pre-sale snapshot.
  expect(await serve(opening + 5 * MINUTE, opening)).toEqual({ status: 200, asOf: opening, sent: 0 });

  // From 12 h to 48 h after the opening the floor is 4 h.
  const ramp = opening + 13 * HOUR_MS;
  expect(await serve(ramp, ramp - 4 * HOUR_MS + 1)).toEqual({ status: 200, asOf: ramp - 4 * HOUR_MS + 1, sent: 0 });
  expect(await serve(ramp, ramp - 4 * HOUR_MS)).toEqual({ status: 200, asOf: ramp - 4 * HOUR_MS, sent: 1 });
  // The window edges: 12 h is the ramp, 48 h is the ordinary rule.
  const twelve = opening + 12 * HOUR_MS;
  expect(await serve(twelve, twelve - 3 * HOUR_MS)).toMatchObject({ status: 200, sent: 0 });
  expect(await serve(twelve - 1, twelve - 1 - 2 * HOUR_MS)).toMatchObject({ status: 200, sent: 1 });
  const late = opening + 48 * HOUR_MS;
  expect(await serve(late - 1, late - 1 - 5 * HOUR_MS)).toMatchObject({ status: 200, sent: 1 });
  expect(await serve(late, late - 5 * HOUR_MS)).toMatchObject({ status: 200, sent: 0 });
});

it("does not serve any snapshot taken before the opening, including one older than 20 hours", async () => {
  const now = opening + 2 * MINUTE;
  for (const age of [2 * MINUTE + 1, 30 * MINUTE, 19 * HOUR_MS + 59 * MINUTE, 20 * HOUR_MS, 23 * HOUR_MS + 59 * MINUTE]) {
    expect(await serve(now, now - age), `age ${age}`).toEqual({ status: 202, asOf: null, sent: 1 });
  }
  expect(await serve(now, now - 2 * MINUTE)).toMatchObject({ status: 200, sent: 0 });
});

it("keeps the 20 h refresh and 24 h limit byte for byte when no sale is open", async () => {
  const cases: [string, number][] = [
    ["before the sale", opening - 5 * DAY_MS],
    ["after the sale", endsAt + 3 * DAY_MS],
  ];
  for (const [label, now] of cases) {
    expect(await serve(now, now - (20 * HOUR_MS - MINUTE)), label).toMatchObject({ status: 200, sent: 0 });
    expect(await serve(now, now - 20 * HOUR_MS), label).toMatchObject({ status: 200, sent: 1 });
    expect(await serve(now, now - (24 * HOUR_MS - MINUTE)), label).toMatchObject({ status: 200, sent: 1 });
    expect(await serve(now, now - 24 * HOUR_MS), label).toEqual({ status: 202, asOf: null, sent: 1 });
    // A snapshot from before an event that has not started yet is not stale.
    expect(await serve(now, now - HOUR_MS - 5 * MINUTE), label).toMatchObject({ status: 200, sent: 0 });
  }
  expect(await serve(opening - 1, opening - 1 - 3 * HOUR_MS)).toMatchObject({ status: 200, sent: 0 });
});

it("ignores cancelled, regional, unconfirmed, other-store and later-moved events", async () => {
  const now = opening + 2 * MINUTE;
  const pre = now - 30 * MINUTE;
  const set = (sql: string) => env.DB.prepare(`UPDATE price_sale_event SET ${sql} WHERE id = ?1`).bind(EVENT).run();
  const original = (await env.DB.prepare("SELECT starts_at, ends_at, name, source_url FROM price_sale_event WHERE id = ?1")
    .bind(EVENT).first<{ starts_at: number; ends_at: number; name: string; source_url: string }>())!;
  const restore = () => env.DB.prepare(`UPDATE price_sale_event SET starts_at = ?2, ends_at = ?3, region = NULL,
    cancelled_at = NULL, name = ?4, source_url = ?5 WHERE id = ?1`)
    .bind(EVENT, original.starts_at, original.ends_at, original.name, original.source_url).run();
  try {
    expect(await serve(now, pre)).toEqual({ status: 202, asOf: null, sent: 1 });
    await set(`cancelled_at = ${opening - HOUR_MS}`);
    expect(await serve(now, pre)).toMatchObject({ status: 200, asOf: pre, sent: 0 });
    await restore();
    await set("region = 'us'");
    expect(await serve(now, pre)).toMatchObject({ status: 200, asOf: pre, sent: 0 });
    await restore();
    await set("name = NULL, source_url = NULL");
    expect(await serve(now, pre)).toMatchObject({ status: 200, asOf: pre, sent: 0 });
    await restore();
    // Moved later: the sale has not opened at `now`.
    await set(`starts_at = ${opening + 2 * DAY_MS}, ends_at = ${endsAt + 2 * DAY_MS}`);
    expect(await serve(now, pre)).toMatchObject({ status: 200, asOf: pre, sent: 0 });
    // Moved earlier: the snapshot was taken after the new opening.
    await set(`starts_at = ${pre - HOUR_MS}`);
    expect(await serve(now, pre)).toMatchObject({ status: 200, asOf: pre, sent: 0 });
    // Moved to now: a snapshot from before the move target is pre-sale.
    await set(`starts_at = ${pre + MINUTE}`);
    expect(await serve(now, pre)).toEqual({ status: 202, asOf: null, sent: 1 });
    await restore();
    await env.DB.prepare("INSERT INTO price_sale_event (id, store, starts_at, ends_at) VALUES ('gog-test', 'gog', ?1, ?2)")
      .bind(opening - 2 * DAY_MS, endsAt).run();
    await set(`cancelled_at = ${opening - HOUR_MS}`);
    expect(await serve(now, pre)).toMatchObject({ status: 200, asOf: pre, sent: 0 });
  } finally {
    await env.DB.prepare("DELETE FROM price_sale_event WHERE id = 'gog-test'").run();
    await restore();
  }
});

it("makes one build for concurrent link requests and one rebuild after opening", async () => {
  await resetPrices();
  await plant(opening - 30 * MINUTE);
  at(opening + 5 * MINUTE);
  const send = vi.fn(async () => {});
  const workerEnv = { ...env, REFRESH_QUEUE: { send } } as unknown as WorkerEnv;
  const ask = () => router.handle(new Request(BASE + "/v1/exports/prices", {
    headers: { Authorization: `Bearer ${pro.key}` },
  }), workerEnv, createExecutionContext());
  const responses = await Promise.all([ask(), ask(), ask()]);
  expect(responses.map((response) => response.status)).toEqual([202, 202, 202]);
  expect(send).toHaveBeenCalledExactlyOnceWith({ kind: EXPORT_JOB, dataset: "prices" });
  // Delivering the one message builds once; a duplicate delivery finds the snapshot ready.
  expect(await buildExport(workerEnv, "prices", Date.now())).toMatchObject({ result: "published" });
  expect(await buildExport(workerEnv, "prices", Date.now())).toEqual({ result: "already_ready" });
  expect((await ask()).status).toBe(200);
  expect(send).toHaveBeenCalledOnce();
});

it("rebuilds past the sale floor and skips the build inside it", async () => {
  await resetPrices();
  await plant(opening + 10 * MINUTE);
  at(opening + 30 * MINUTE);
  expect(await buildExport(env, "prices", Date.now())).toEqual({ result: "already_ready" });
  at(opening + 70 * MINUTE);
  expect(await buildExport(env, "prices", Date.now())).toMatchObject({ result: "published" });
});

it("leaves ranks and mappings exports on their own rules", async () => {
  const now = opening + 2 * MINUTE;
  for (const kind of ["mappings", "ranks"]) await plant(opening - 30 * MINUTE, kind);
  await env.DB.prepare("DELETE FROM job_lease WHERE name LIKE 'bulk.export.%'").run();
  at(now);
  for (const kind of ["mappings", "ranks"]) {
    const { response } = await request(`/v1/exports/${kind}`);
    expect(response.status, kind).toBe(200);
    expect(Date.parse((await response.json<{ as_of: string }>()).as_of)).toBe(opening - 30 * MINUTE);
    // Mappings are inside their 20 h floor. Ranks decide on their own hourly upload age, which a fake clock ignores.
    if (kind === "mappings") expect(sends, kind).not.toHaveBeenCalled();
  }
});

it("adds one indexed read per prices link that has a servable snapshot and none otherwise", async () => {
  const reads = vi.fn((sql: string) => env.DB.prepare(sql));
  const db = { prepare: reads, batch: env.DB.batch.bind(env.DB) };
  const now = opening + 2 * MINUTE;
  await env.DATA.delete("exports/v1/latest/prices");
  expect(await latestExport(env.DATA, "prices", now, db)).toBeNull();
  await plant(opening + MINUTE);
  await plant(opening - HOUR_MS, "mappings");
  await plant(opening - HOUR_MS, "ranks");
  expect(await latestExport(env.DATA, "mappings", now, db)).not.toBeNull();
  expect(await latestExport(env.DATA, "ranks", now, db)).not.toBeNull();
  expect(reads).not.toHaveBeenCalled();
  expect(await latestExport(env.DATA, "prices", now, db)).not.toBeNull();
  expect(reads).toHaveBeenCalledOnce();
  const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${reads.mock.calls[0][0]}`).bind(now).all<{ detail: string }>();
  expect(plan.results.map((row) => row.detail).join("\n")).toContain("price_sale_event");
  expect(plan.results.map((row) => row.detail).join("\n")).not.toMatch(/SCAN price_sale_event\b(?! USING)/);
});
