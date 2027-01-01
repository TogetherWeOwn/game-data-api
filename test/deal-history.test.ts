import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { buildExport, EXPORT_JOB } from "../src/exports/storage";
import { router, type WorkerEnv } from "../src/index";
import { listDeals } from "../src/offers/deals";
import { HOUR_MS } from "../src/prices/engine";
import { BASE, createAccount, migrate } from "./helpers";

const first = Date.parse("2026-12-01T12:00:00Z");
const second = first + HOUR_MS;
const refresh = first + 20 * HOUR_MS;
const iso = (at: number) => new Date(at).toISOString();

afterEach(() => {
  vi.useRealTimers();
});

const selection = (productId: string) => ({
  gameId: `game-${productId}`,
  productId,
  store: "steam",
  region: "us",
});

async function dealPages(limit: number) {
  const url = new URL("https://fixture.test/v1/deals?store=steam&region=us&currency=USD");
  url.searchParams.set("limit", String(limit));
  const pages = [];
  const seen = new Set<string>();
  for (;;) {
    const { body } = await listDeals(env, url, Date.now());
    for (const item of body.items) expect(item.changedAt).toBe(iso(first - 1));
    pages.push(
      body.items.map(({ gameId, productId, store, region }) => ({
        gameId,
        productId,
        store,
        region,
      })),
    );
    if (body.next === null) return pages;
    expect(seen).not.toContain(body.next);
    seen.add(body.next);
    url.searchParams.set("cursor", body.next);
  }
}

async function capturePages() {
  const pages = await dealPages(2);
  expect((await dealPages(1)).flat()).toEqual(pages.flat());
  expect(await dealPages(10)).toEqual([pages.flat()]);
  return pages;
}

interface PriceLink {
  download_url: string;
  as_of: string;
  rows: number;
  bytes: number;
}

function readDrops(bytes: ArrayBuffer, link: Pick<PriceLink, "rows" | "bytes">) {
  if (bytes.byteLength !== link.bytes) return null;
  const lines = new TextDecoder().decode(bytes).split("\n");
  if (lines.pop() !== "" || lines.length !== link.rows) return null;
  return lines.map((line) => {
    const row = JSON.parse(line);
    return [
      {
        gameId: row.game_id,
        productId: row.store_product_id,
        store: row.store,
        region: row.region,
      },
      row.previous_minor,
      row.final_minor,
      row.observed_at,
    ];
  });
}

it("rejects a partial download even if it ends on a complete row", () => {
  const prefix = new TextEncoder().encode(
    '{"store_product_id":"100","previous_minor":2000,"final_minor":1000,"observed_at":"2026-12-01T11:59:59.999Z"}\n',
  );
  expect(readDrops(prefix.buffer, { rows: 2, bytes: prefix.length })).toBeNull();
  expect(readDrops(prefix.buffer, { rows: 1, bytes: prefix.length + 1 })).toBeNull();
});

it("keeps live deal pages separate from the price drops published by each cutoff", async () => {
  await migrate();
  const { key } = await createAccount({ plan: "pro" });
  const send = vi.fn(async () => {});
  const worker = { ...env, REFRESH_QUEUE: { send } } as unknown as WorkerEnv;
  async function get(path: string) {
    const request = new Request(new URL(path, BASE), {
      headers: { Authorization: `Bearer ${key}` },
    });
    return router.handle(request, worker, createExecutionContext());
  }
  async function download() {
    const response = await get("/v1/exports/prices");
    expect(response.status).toBe(200);
    const link = await response.json<PriceLink>();
    const file = await get(link.download_url);
    expect(file.status).toBe(200);
    expect(file.headers.get("Content-Type")).toBe("application/x-ndjson");
    const drops = readDrops(await file.arrayBuffer(), link);
    return drops && { capturedAt: Date.now(), asOf: link.as_of, drops };
  }

  const db = env.DB;
  const previous = (id: string) =>
    db
      .prepare(`
    INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency,
      initial_minor, final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
    VALUES ('steam', ?, 'us', ?, 'priced', 'USD', 2000, 2000, 0, 'full', 'store_api', 'direct', 1, 'fixture')
  `)
      .bind(id, first - HOUR_MS);
  const sale = (id: string, discount: number, end: number | null = null) => [
    db
      .prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source)
      VALUES (?1, ?1, ?1, ?1, 'steam')`)
      .bind(`game-${id}`),
    db
      .prepare(`INSERT INTO game_external_ids (provider, external_id, game_id)
      VALUES ('steam', ?1, ?2)`)
      .bind(id, `game-${id}`),
    db
      .prepare(`INSERT INTO price_current (store, product_id, region, changed_at, first_seen_at,
      status, currency, initial_minor, final_minor, discount_percent, sale_ends_at, state_key,
      source_route, fetch_step, api_sellable, source_ref)
      VALUES ('steam', ?1, 'us', ?2, ?3, 'priced', 'USD', 2000, ?4, ?5, ?6, 'sale',
        'store_api', 'direct', 1, 'fixture')`)
      .bind(id, first - 1, first - HOUR_MS, 2000 - 20 * discount, discount, end),
  ];

  await db.batch([
    previous("200"),
    ...sale("200", 50),
    previous("100"),
    ...sale("100", 50, second),
    ...sale("300", 75),
  ]);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(first);
  const missing = await get("/v1/exports/prices");
  expect(missing.status).toBe(202);
  expect(await missing.json()).toEqual({ status: "preparing" });
  expect(send).toHaveBeenCalledExactlyOnceWith({ kind: EXPORT_JOB, dataset: "prices" });
  send.mockClear();
  expect(await buildExport(worker, "prices", Date.now())).toMatchObject({
    result: "published",
    rows: 2,
  });
  const earlier = await download();
  // The tie crosses the page boundary. An advertised discount alone proves no drop.
  expect(await capturePages()).toEqual([[selection("300"), selection("100")], [selection("200")]]);

  // Both the missing prior price and a higher discount predate the first cutoff.
  // Neither was in the export available then.
  vi.setSystemTime(second - 1);
  await db.batch([previous("300"), previous("400"), ...sale("400", 90)]);
  const leaders = [selection("400"), selection("300")];
  const pages = [leaders, [selection("200")]];
  // A full last page still carries a cursor to an empty page.
  expect(await capturePages()).toEqual([leaders, [selection("100"), selection("200")], []]);
  vi.setSystemTime(second);
  // The offer expires at the cutoff but its drop remains in the seven-day file.
  expect(await capturePages()).toEqual(pages);
  expect(await buildExport(worker, "prices", Date.now())).toEqual({ result: "already_ready" });
  const hourLater = await download();
  vi.setSystemTime(second + 1);
  expect(await capturePages()).toEqual(pages);
  vi.setSystemTime(refresh - 1);
  expect(await buildExport(worker, "prices", Date.now())).toEqual({ result: "already_ready" });
  expect(send).not.toHaveBeenCalled();

  // At 20 hours the request serves the old file while asking for its replacement.
  vi.setSystemTime(refresh);
  const pending = await download();
  expect(send).toHaveBeenCalledExactlyOnceWith({ kind: EXPORT_JOB, dataset: "prices" });
  expect(await buildExport(worker, "prices", Date.now())).toMatchObject({
    result: "published",
    rows: 4,
  });
  const latest = await download();
  expect(await capturePages()).toEqual(pages);

  const original = [
    [selection("100"), 2000, 1000, iso(first - 1)],
    [selection("200"), 2000, 1000, iso(first - 1)],
  ];
  expect(earlier).toEqual({ capturedAt: first, asOf: iso(first), drops: original });
  expect(hourLater).toEqual({ capturedAt: second, asOf: iso(first), drops: original });
  expect(pending).toEqual({ capturedAt: refresh, asOf: iso(first), drops: original });
  expect(latest).toEqual({
    capturedAt: refresh,
    asOf: iso(refresh),
    drops: [
      ...original,
      [selection("300"), 2000, 500, iso(first - 1)],
      [selection("400"), 2000, 200, iso(first - 1)],
    ],
  });
});
