import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import { publishCatalogLinks } from "../src/catalog/listing-links";
import { getGame } from "../src/catalog/repository";
import { priceRows } from "../src/exports/data";
import { buildExport, EXPORT_JOB } from "../src/exports/storage";
import { router, type WorkerEnv } from "../src/index";
import { DAY_MS, HOUR_MS } from "../src/prices/engine";
import { handleQueue } from "../src/queue";
import { BASE, admin, call, createAccount, migrate, type CreatedAccount } from "./helpers";

const GAME = "00000000-0000-4000-8000-000000000001";
const MERGED = "00000000-0000-4000-8000-000000000002";
const start = Date.now();
let pro: CreatedAccount;
let business: CreatedAccount;

beforeAll(async () => {
  await migrate();
  [pro, business] = await Promise.all([
    createAccount({ plan: "pro" }),
    createAccount({ plan: "business" }),
  ]);
});

const mapping = (store: string, id: string, game = GAME) =>
  env.DB.prepare(
    "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES (?, ?, ?)",
  ).bind(store, id, game);

function price(id: string, sellable = 1, source = "store_api", at = start, store = "steam") {
  return env.DB.prepare(`
    INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor,
      discount_percent, state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at)
    VALUES (?5, ?1, 'us', 'priced', 'USD', 2000, 1000, 50, 'state', ?2, ?3, 'direct', ?4, 'private/raw-source', ?2)
  `).bind(id, at, source, sellable, store);
}

function previousPrice(
  id: string,
  sellable = 1,
  source = "store_api",
  amount = 2000,
  store = "steam",
) {
  return env.DB.prepare(`
    INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
      final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
    VALUES (?1, ?2, 'us', ?3, 'priced', 'USD', ?4, ?4, 0, 'previous', ?5, 'direct', ?6, 'private/raw-source')
  `).bind(store, id, start - 9 * DAY_MS, amount, source, sellable);
}

const get = (path: string, key = pro.key) => call(path, { key });
async function link(kind: string, key = pro.key) {
  const response = await get(`/v1/exports/${kind}`, key);
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return response.json<{
    download_url: string;
    rows: number;
    bytes: number;
    as_of: string;
    expires_at: string;
  }>();
}
const urlPath = (url: string) => new URL(url).pathname + new URL(url).search;
const lines = (text: string) =>
  text
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as object);
const readFile = async (response: Response) =>
  new TextDecoder().decode(await response.arrayBuffer());

it("uses the paid entitlement, deduplicates preparation and meters every admitted call to the key", async () => {
  const plans = await (
    await call("/v1/plans")
  ).json<{ data: { id: string; bulkExports: boolean }[] }>();
  expect(plans.data.map(({ id, bulkExports }) => [id, bulkExports])).toEqual([
    ["free", false],
    ["starter", false],
    ["pro", true],
    ["business", true],
  ]);
  expect((await call("/v1/exports/prices")).status).toBe(401);
  for (const plan of ["free", "starter", "internal"]) {
    const { key } = await createAccount({ plan });
    expect((await get("/v1/exports/prices", key)).status).toBe(403);
  }

  const send = vi.fn(async () => {});
  const writeDataPoint = vi.fn();
  const workerEnv = {
    ...env,
    REFRESH_QUEUE: { send },
    METERING: { writeDataPoint },
  } as unknown as WorkerEnv;
  const request = (path: string) =>
    router.handle(
      new Request(BASE + path, {
        headers: { Authorization: `Bearer ${pro.key}` },
      }),
      workerEnv,
      createExecutionContext(),
    );
  const responses = await Promise.all([
    request("/v1/exports/prices"),
    request("/v1/exports/prices"),
  ]);
  for (const response of responses) {
    expect(response.status).toBe(202);
    expect(response.headers.get("Retry-After")).toBe("30");
    expect(await response.json()).toEqual({ status: "preparing" });
  }
  expect(send).toHaveBeenCalledExactlyOnceWith({ kind: EXPORT_JOB, dataset: "prices" });

  await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata, merged_into)
      VALUES (?1, 'game', 'Private Title', 'private title', 'igdb', '{"cover":"private"}', NULL),
             (?2, 'merged', 'Merged Title', 'merged title', 'igdb', '{}', ?1)
    `).bind(GAME, MERGED),
    ...["100", "200", "300", "400", "600"].map((id) => mapping("steam", id)),
    mapping("steam", "700", MERGED),
    mapping("gog", "100"),
    mapping("igdb", "919191"),
    mapping("unknownstore", "private-unknown"),
    price("100", 1, "store_api", start - DAY_MS),
    price("200", 0),
    price("300", 1, "affiliate_feed"),
    price("400", 1, "store_api", start - 8 * DAY_MS),
    price("500"),
    price("600"),
    price("700"),
    price("100", 1, "store_api", start, "gog"),
    ...["100", "200", "300", "400", "500", "700"].map((id) => previousPrice(id)),
    previousPrice("600", 1, "affiliate_feed"),
    previousPrice("100", 1, "store_api", 2000, "gog"),
  ]);
  const ack = vi.fn();
  const retry = vi.fn();
  await handleQueue(
    {
      messages: [{ body: { kind: EXPORT_JOB, dataset: "prices" }, ack, retry }],
    } as unknown as MessageBatch<unknown>,
    workerEnv,
  );
  expect(ack).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();

  const readyResponse = await request("/v1/exports/prices");
  const ready = await readyResponse.json<{ download_url: string; rows: number; bytes: number }>();
  expect(readyResponse.status).toBe(200);
  expect(ready.rows).toBe(1);
  const file = await request(urlPath(ready.download_url));
  expect(file.status).toBe(200);
  expect(file.headers.get("Content-Type")).toBe("application/x-ndjson");
  expect(file.headers.get("Content-Disposition")).toBe(
    'attachment; filename="game-data-prices.ndjson"',
  );
  expect(file.headers.get("Cache-Control")).toBe("private, no-store");
  const data = await readFile(file);
  expect(data.length).toBe(ready.bytes);
  expect(lines(data)).toEqual([
    {
      game_id: GAME,
      store: "steam",
      store_name: "Steam",
      store_url: "https://store.steampowered.com/app/100/?cc=us",
      store_product_id: "100",
      region: "us",
      currency: "USD",
      exponent: 2,
      previous_minor: 2000,
      final_minor: 1000,
      drop_minor: 1000,
      observed_at: new Date(start - DAY_MS).toISOString(),
    },
  ]);
  expect(
    writeDataPoint.mock.calls.map(([event]) => [event.blobs[0], event.blobs[2], event.doubles[3]]),
  ).toEqual([
    [pro.keyId, "/v1/exports/:dataset", 1],
    [pro.keyId, "/v1/exports/:dataset", 1],
    [pro.keyId, "/v1/exports/:dataset", 1],
    [pro.keyId, "/v1/exports/:dataset/:snapshot", 1],
  ]);
});

it("binds links to the paid key, dataset and exact file and rejects invalid signatures before serving R2", async () => {
  const ready = await link("prices");
  const path = urlPath(ready.download_url);
  expect(Date.parse(ready.expires_at) - Date.now()).toBeGreaterThan(14 * 60_000);
  expect((await call(path)).status).toBe(401);
  expect((await get(path, business.key)).status).toBe(403);
  const secondKey = await admin(`/v1/admin/accounts/${pro.accountId}/keys`, "POST", {
    name: "Other key",
  });
  const { key } = await secondKey.json<{ key: { id: string; secret: string } }>();
  expect((await get(path, key.secret)).status).toBe(403);

  for (const bad of [
    path.replace("/prices/", "/mappings/"),
    path.split("?")[0],
    path.replace(/expires=\d+/, "expires=1"),
    path + "&sig=" + "0".repeat(64),
    path.replace(/sig=[a-f0-9]{64}/, "sig=" + "0".repeat(64)),
  ]) {
    const response = await get(bad);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_export_signature" } });
  }
  expect((await get("/v1/exports/unknown")).status).toBe(404);

  await admin(`/v1/admin/accounts/${pro.accountId}/keys/${key.id}`, "DELETE");
});

it("exports catalog IDs and derived rank fields, with display data excluded", async () => {
  const at = Math.floor(start / HOUR_MS) * HOUR_MS;
  await env.DB.prepare(`
    INSERT INTO global_blend (at, rank, subject, game_id, steam_appid, score, rank_24h, score_24h)
    VALUES (?1, 1, ?2, ?3, 100, 50, 5, 39)
  `)
    .bind(at, `game:${GAME}`, GAME)
    .run();

  const mergedLookup = await getGame(env.DB, { provider: "steam", external_id: "700" });
  expect(mergedLookup?.id).toBe(GAME);
  expect(await buildExport(env, "mappings", Date.now())).toMatchObject({
    result: "published",
    rows: 7,
  });
  const mappingLink = await link("mappings", business.key);
  const mappings = lines(
    await readFile(await get(urlPath(mappingLink.download_url), business.key)),
  );
  expect(mappings).toEqual([
    { game_id: GAME, store: "gog", store_product_id: "100" },
    ...["100", "200", "300", "400", "600", "700"].map((id) => ({
      game_id: GAME,
      store: "steam",
      store_product_id: id,
    })),
  ]);

  expect(await buildExport(env, "ranks", Date.now())).toMatchObject({
    result: "published",
    rows: 1,
  });
  expect(await buildExport(env, "ranks", Date.now())).toEqual({ result: "already_ready" });
  const rankLink = await link("ranks");
  expect(rankLink.as_of).toBe(new Date(at).toISOString());
  expect(lines(await readFile(await get(urlPath(rankLink.download_url))))).toEqual([
    {
      rank: 1,
      game_id: GAME,
      steam_appid: 100,
      score: 50,
      rank_change_24h: 4,
      rank_change_7d: null,
      score_change_24h: 11,
      score_change_7d: null,
    },
  ]);
});

it("serves a usable file while preparing its replacement", async () => {
  const key = "exports/v1/latest/mappings";
  const latest = (await env.DATA.head(key))!;
  await env.DATA.put(key, "", {
    customMetadata: { ...latest.customMetadata, asOf: String(Date.now() - 23 * HOUR_MS) },
  });
  const send = vi.fn(async () => {});
  const workerEnv = { ...env, REFRESH_QUEUE: { send } } as unknown as WorkerEnv;
  const response = await router.handle(
    new Request(BASE + "/v1/exports/mappings", {
      headers: { Authorization: `Bearer ${pro.key}` },
    }),
    workerEnv,
    createExecutionContext(),
  );
  expect(response.status).toBe(200);
  expect(send).toHaveBeenCalledExactlyOnceWith({ kind: EXPORT_JOB, dataset: "mappings" });
  const { download_url: downloadUrl } = await response.json<{ download_url: string }>();
  expect((await get(urlPath(downloadUrl))).status).toBe(200);
});

it("keeps an issued download intact when publishing a multipart replacement", async () => {
  const linkBefore = await link("mappings");
  const split = 8 * 1024 * 1024;
  // 23967 rows × 350 bytes + 92 JSON prefix bytes + 65 ID bytes put ® at 8 MiB - 1.
  const boundaryId = "23968".padEnd(65, "x") + "®" + "y".repeat(189);
  await env.DB.prepare(`
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM seq WHERE n < 28000)
    INSERT INTO game_external_ids (provider, external_id, game_id)
    SELECT 'gamesporium', CASE WHEN n = 23968 THEN ? ELSE printf('%05d%0250d', n, 0) END, ? FROM seq
  `)
    .bind(boundaryId, GAME)
    .run();

  const result = await buildExport(env, "mappings", Date.now() + DAY_MS);
  expect(result).toMatchObject({ result: "published", rows: 28007 });
  const replacement = await link("mappings");
  expect(replacement.bytes).toBeGreaterThan(split);
  const file = await get(urlPath(replacement.download_url));
  const bytes = new Uint8Array(await file.arrayBuffer());
  expect(bytes.byteLength).toBe(replacement.bytes);
  const rows = lines(new TextDecoder().decode(bytes));
  expect(rows).toHaveLength(28007);
  expect(rows[0]).toHaveProperty("store_product_id", "00001".padEnd(255, "0"));
  expect(rows[23967]).toHaveProperty("store_product_id", boundaryId);
  expect([bytes[split - 1], bytes[split]]).toEqual([0xc2, 0xae]);
  expect(rows[27999]).toHaveProperty("store_product_id", "28000".padEnd(255, "0"));
  expect((await get(urlPath(linkBefore.download_url))).status).toBe(200);
});

it("keeps regular-price export candidates in sync with current prices and appended history", async () => {
  const product = "930001";
  const at = start - DAY_MS;
  const current = env.DB.prepare(`
    INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor,
      discount_percent, state_key, changed_at, source_route, fetch_step, api_sellable, source_ref, first_seen_at)
    VALUES ('steam', ?1, 'us', 'priced', 'USD', 1000, 1000, 0, 'state', ?2, 'store_api', 'direct', 1, 'raw', ?2)
  `).bind(product, at);
  const snapshot = (observedAt: number, sellable: number, amount: number) =>
    env.DB.prepare(`
    INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
      final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
    VALUES ('steam', ?1, 'us', ?2, 'priced', 'USD', ?4, ?4, 0, 'previous', 'store_api', 'direct', ?3, 'raw')
  `).bind(product, observedAt, sellable, amount);
  const exported = async () => {
    const usage = { d1_rows_read: 0 };
    for await (const row of priceRows(env.DB, start, usage)) {
      if (row.store_product_id === product) return row;
    }
  };
  await env.DB.batch([
    mapping("steam", product),
    current,
    snapshot(at - 10, 1, 2000),
    snapshot(at, 1, 500),
  ]);
  expect(await exported()).toMatchObject({ previous_minor: 2000, final_minor: 1000 });

  await snapshot(at - 5, 0, 2000).run();
  expect(await exported()).toBeUndefined();
  await snapshot(at - 2, 1, 1500).run();
  expect(await exported()).toMatchObject({ previous_minor: 1500, final_minor: 1000 });
  await env.DB.prepare(
    "UPDATE price_current SET changed_at = ? WHERE store = 'steam' AND product_id = ?",
  )
    .bind(at + 1, product)
    .run();
  expect(await exported()).toBeUndefined();
  const { results } = await env.DB.prepare(
    "SELECT changed_at FROM steam_export_regular_price_drops WHERE product_id = ?",
  )
    .bind(product)
    .all();
  expect(results).toHaveLength(0);
});

it.each(["battlenet", "ea"])("rejects a mixed %s export", async (store) => {
  const marker = "exports/v1/latest/mappings";
  const old = (await env.DATA.head(marker))!.customMetadata!;
  const files = "exports/v1/files/mappings/";
  const before = (await env.DATA.list({ prefix: files })).objects.map(({ key }) => key);
  await env.DB.prepare(`
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM seq WHERE n < 1001)
    INSERT INTO game_external_ids (provider, external_id, game_id)
    SELECT ?2, printf('x/%04d', n), ?1 FROM seq
  `)
    .bind(MERGED, store)
    .run();

  let changed = false;
  const prepare = (sql: string): D1PreparedStatement => {
    const statement = env.DB.prepare(sql);
    if (!sql.includes("FROM game_external_ids ids")) return statement;
    return {
      bind: (...args: unknown[]) => ({
        all: async () => {
          const page = await statement.bind(...args).all();
          if (!changed && args[0] === store && page.results.length === 1000) {
            if (store === "ea") {
              // A pre-guard listing publisher deletes both links in one transaction.
              await env.DB.prepare(`DELETE FROM game_external_ids
                WHERE provider = 'ea' AND external_id IN ('x/0001', 'x/1001')`).run();
            } else {
              await env.DB.prepare("UPDATE games SET merged_into = NULL WHERE id = ?1")
                .bind(MERGED)
                .run();
            }
            changed = true;
          }
          return page;
        },
      }),
    } as D1PreparedStatement;
  };
  const racingEnv = { ...env, DB: { prepare } } as unknown as WorkerEnv;
  const now = Number(old.asOf) + 21 * HOUR_MS;
  await expect(buildExport(racingEnv, "mappings", now)).rejects.toThrow(
    "mapping_export_catalog_changed",
  );
  expect(changed).toBe(true);
  expect((await env.DATA.head(marker))?.customMetadata).toEqual(old);
  expect((await env.DATA.list({ prefix: files })).objects.map(({ key }) => key)).toEqual(before);

  await expect(buildExport(env, "mappings", now)).resolves.toMatchObject({ result: "published" });
  const published = (await env.DATA.head(marker))!.customMetadata!;
  expect(published.id).not.toBe(old.id);
  const object = (await env.DATA.get(`${files}${published.id}.ndjson`))!;
  const rows = lines(await object.text()) as Array<{
    game_id: string;
    store: string;
    store_product_id: string;
  }>;
  const exported = rows.filter((row) => row.store === store);
  if (store === "ea") {
    expect(exported).toHaveLength(999);
    expect(exported.map((row) => row.store_product_id)).toEqual(
      Array.from({ length: 999 }, (_, i) => `x/${String(i + 2).padStart(4, "0")}`),
    );
  } else {
    expect(exported.map(({ game_id }) => game_id)).toEqual(Array(1001).fill(MERGED));
  }
});

it("invalidates a mapping export for changed listing links and leaves no-op pages clean", async () => {
  const product = "export-guard/export-guard";
  const mapped = new Map([[product, { gameId: GAME, method: "title" as const }]]);
  const dirty = () =>
    env.DB.prepare("SELECT dirty FROM mapping_export_guard WHERE singleton = 1").first<number>(
      "dirty",
    );

  await env.DB.prepare(
    "INSERT INTO mapping_export_guard (singleton, token) VALUES (1, 'fixture')",
  ).run();
  try {
    expect(
      await publishCatalogLinks(
        env.DB,
        "ea",
        [product],
        { mapped, ambiguous: new Map() },
        () => start,
      ),
    ).toMatchObject({ written: 1 });
    expect(await dirty()).toBe(1);

    await env.DB.prepare("UPDATE mapping_export_guard SET dirty = 0 WHERE singleton = 1").run();
    expect(
      await publishCatalogLinks(
        env.DB,
        "ea",
        [product],
        { mapped, ambiguous: new Map() },
        () => start,
      ),
    ).toMatchObject({ written: 0, unlinked: 0 });
    expect(await dirty()).toBe(0);

    expect(
      await publishCatalogLinks(
        env.DB,
        "ea",
        [product],
        {
          mapped: new Map(),
          ambiguous: new Map(),
        },
        () => start + 1,
        "gone",
      ),
    ).toMatchObject({ unlinked: 1 });
    expect(await dirty()).toBe(1);
  } finally {
    await env.DB.prepare("DELETE FROM mapping_export_guard WHERE singleton = 1").run();
  }
});
