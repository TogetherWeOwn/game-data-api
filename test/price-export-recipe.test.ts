import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { EXPORT_JOB } from "../src/exports/storage";
import { router, type WorkerEnv } from "../src/index";
import { DAY_MS } from "../src/prices/engine";
import type { PriceHistory } from "../src/prices/read";
import { handleQueue } from "../src/queue";
import { BASE, call, createAccount, migrate } from "./helpers";

it("matches the documented watchlist and request counts on an isolated Starter and Pro fixture", async () => {
  await migrate();
  const [starter, pro] = await Promise.all([
    createAccount({ plan: "starter" }),
    createAccount({ plan: "pro" }),
  ]);
  const now = Date.now();
  const game = "00000000-0000-4000-8000-000000000001";
  const watchlist = Array.from({ length: 12 }, (_, index) => String(100 + index));
  const insertHistory = env.DB.prepare(`INSERT INTO game_price_snapshot
    (store, product_id, region, observed_at, status, currency, initial_minor, final_minor,
     discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
    VALUES ('steam', ?1, 'us', ?2, 'priced', 'USD', 2000, ?3, ?4, ?5, 'store_api', 'direct', 1, 'fixture')`);
  const insertCurrent = env.DB.prepare(`INSERT INTO price_current
    (store, product_id, region, changed_at, first_seen_at, status, currency, initial_minor, final_minor,
     discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
    VALUES ('steam', ?1, 'us', ?2, ?3, 'priced', 'USD', 2000, ?4, ?5, 'latest', 'store_api', 'direct', 1, 'fixture')`);
  const map = env.DB.prepare(
    "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', ?, ?)",
  );
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata)
      VALUES (?, 'fixture', 'Fixture', 'fixture', 'igdb', '{}')`).bind(game),
    ...[...watchlist, "999"].flatMap((id) => {
      const previous = now - 8 * DAY_MS;
      const latest = now - DAY_MS;
      const final = ["100", "101", "102", "999"].includes(id) ? 1000 : 2000;
      const discount = id === "102" ? 99 : final < 2000 ? 50 : 0;
      return [
        map.bind(id, game),
        insertCurrent.bind(id, latest, previous, final, discount),
        insertHistory.bind(
          id,
          previous,
          id === "102" ? 2000 : 1500,
          id === "102" ? 0 : 25,
          "previous",
        ),
        insertHistory.bind(id, latest, final, discount, "latest"),
      ];
    }),
  ]);

  const send = vi.fn(async () => {});
  const workerEnv = { ...env, REFRESH_QUEUE: { send } } as unknown as WorkerEnv;
  const statuses: number[] = [];
  const get = async (path: string, key: string) => {
    const response = await router.handle(
      new Request(new URL(path, BASE), {
        headers: { Authorization: `Bearer ${key}` },
      }),
      workerEnv,
      createExecutionContext(),
    );
    statuses.push(response.status);
    return response;
  };

  const endpoint = "/v1/exports/prices";
  const denied = await get(endpoint, starter.key);
  expect(statuses.splice(0)).toEqual([403]);
  expect(await denied.json()).toMatchObject({ error: { code: "entitlement_required" } });
  expect(send).not.toHaveBeenCalled();
  const preparing = await get(endpoint, pro.key);
  expect(preparing.status).toBe(202);
  expect(preparing.headers.get("Retry-After")).toBe("30");
  expect(send).toHaveBeenCalledExactlyOnceWith({ kind: EXPORT_JOB, dataset: "prices" });
  const ack = vi.fn();
  const messages = [{ body: { kind: EXPORT_JOB, dataset: "prices" }, ack, retry: vi.fn() }];
  await handleQueue({ messages } as unknown as MessageBatch<unknown>, workerEnv);
  expect(ack).toHaveBeenCalledOnce();

  async function download() {
    const link = await (
      await get(endpoint, pro.key)
    ).json<{
      download_url: string;
      as_of: string;
      bytes: number;
      rows: number;
    }>();
    const file = await get(link.download_url, pro.key);
    expect(file.headers.get("Content-Type")).toBe("application/x-ndjson");
    const bytes = await file.arrayBuffer();
    expect(bytes.byteLength).toBe(link.bytes);
    const rows = new TextDecoder()
      .decode(bytes)
      .trimEnd()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            store_product_id: string;
            observed_at: string;
            region: string;
            currency: string;
            previous_minor: number;
            final_minor: number;
          },
      );
    expect(rows).toHaveLength(link.rows);
    return { rows, asOf: Date.parse(link.as_of) };
  }

  const cold = await download();
  expect(statuses.splice(0)).toEqual([202, 200, 200]);
  const ready = await download();
  expect(statuses.splice(0)).toEqual([200, 200]);
  expect(ready).toEqual(cold);
  const changes = ready.rows
    .filter(
      (row) =>
        row.region === "us" && row.currency === "USD" && watchlist.includes(row.store_product_id),
    )
    .map((row) => [row.store_product_id, row.observed_at, row.previous_minor, row.final_minor]);

  const poll = [];
  let observations = 0;
  for (const id of watchlist) {
    const response = await get(
      `/v1/prices/steam/${id}/history?region=us&limit=2&before=${ready.asOf + 1}`,
      starter.key,
    );
    const { changes: history } = await response.json<PriceHistory>();
    observations += history.length;
    const [latest, previous] = history;
    if (
      latest.observedAt &&
      Date.parse(latest.observedAt) >= ready.asOf - 7 * DAY_MS &&
      latest.status === "priced" &&
      previous.status === "priced" &&
      latest.price?.currency === "USD" &&
      previous.price?.currency === latest.price.currency &&
      latest.price.finalMinor !== null &&
      previous.price.finalMinor !== null &&
      latest.price.finalMinor < previous.price.finalMinor
    ) {
      poll.push([id, latest.observedAt, previous.price.finalMinor, latest.price.finalMinor]);
    }
  }
  expect(statuses).toEqual(Array(12).fill(200));
  expect(observations).toBe(24);
  expect(poll).toHaveLength(2);
  expect(changes).toEqual(poll);
  expect(ready.rows).toHaveLength(3);
});

it("links pricing and the current upgrade path to the downloadable server sample", async () => {
  const pricing = await (await call("/pricing")).text();
  expect(pricing).toContain('href="/docs#steam-price-export"');
  const docs = await (await call("/docs")).text();
  const recipe = docs.split('id="steam-price-export"')[1]?.split("<h3>")[0];
  expect(recipe).toContain('href="/contact"');
  expect(recipe).toContain('href="/docs/price-export.mjs" download');
  const sample = await call("/docs/price-export.mjs");
  expect(sample.status).toBe(200);
  expect(sample.headers.get("Content-Type")).toContain("text/plain");
  expect(sample.headers.get("Content-Disposition")).toBe('attachment; filename="price-export.mjs"');
  expect(await sample.text()).toContain('from "node:stream/promises"');
});
