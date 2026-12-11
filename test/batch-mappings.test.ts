import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { MAX_MAPPING_BATCH_BYTES, type IgdbGame } from "../src/catalog/model";
import { importIgdbGames, importStoreGames } from "../src/catalog/repository";
import { router } from "../src/index";
import { call, createAccount, migrate } from "./helpers";

const path = "/v1/games/mappings";
const post = (body: string) => ({
  method: "POST",
  body,
  headers: { "Content-Type": "application/json" },
});
const steam = { provider: "steam", external_id: "620" };

it("requires a key and bounds the submitted list and JSON body", async () => {
  await migrate();
  const { key } = await createAccount({ plan: "internal" });
  const submit = (body: string) => call(path, { ...post(body), key });
  expect((await call(path, post(JSON.stringify({ ids: [steam] })))).status).toBe(401);
  for (const [ids, code] of [
    [[], "invalid_request"],
    [[null], "invalid_request"],
    [[{ ...steam, provider: "igdb" }], "invalid_provider"],
    [[{ ...steam, external_id: 620 }], "invalid_external_id"],
    [Array.from({ length: 101 }, () => steam), "too_many_ids"],
  ] as const) {
    const response = await submit(JSON.stringify({ ids }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code } });
  }
  expect((await submit(" ".repeat(MAX_MAPPING_BATCH_BYTES + 1))).status).toBe(413);
  const id = { provider: "gamesporium", external_id: "🚀".repeat(255) };
  const ids = Array.from({ length: 100 }, () => id);
  const response = await submit(JSON.stringify({ ids }).replaceAll("🚀", "\\ud83d\\ude80"));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    items: ids.map((input) => ({ ...input, mapping: null, error: "game_not_found" })),
  });
});

it("matches 100 cold single lookups with one metered request and indexed D1 reads", async () => {
  await migrate();
  const { key } = await createAccount({ plan: "starter" });
  const fixtures = Array.from({ length: 30 }, (_, i) => ({
    external_id: String(8000 + i),
    name: `Batch game ${i}`,
  }));
  await importStoreGames(env.DB, "steam", fixtures);
  await env.DB.prepare(`INSERT INTO game_external_ids (provider, external_id, game_id, store_game_id)
    SELECT 'fanatical', 'game/' || external_id, game_id, game_id FROM game_external_ids
    WHERE provider = 'steam' AND external_id BETWEEN '8000' AND '8029'`).run();
  const igdbGames: IgdbGame[] = fixtures.map(({ external_id, name }, i) => ({
    external_id: String(1000 + i),
    name,
    metadata: {
      first_release_date: null,
      genres: [],
      platforms: [],
      igdb_game_url: `https://www.igdb.com/games/batch-game-${i}`,
    },
    external_ids: [
      { provider: "steam", external_id },
      { provider: "gog", external_id: String(9000 + i) },
    ],
  }));
  await importIgdbGames(env.DB, igdbGames);
  const ids = fixtures.flatMap(({ external_id }, i) => [
    { provider: "fanatical", external_id: `game/${external_id}` },
    ...igdbGames[i].external_ids,
    ...(i % 3 === 0 ? [{ provider: "gog", external_id: String(2000 + i) }] : []),
  ]);
  expect(ids).toHaveLength(100);

  const reads: { sql: string; args: unknown[]; rows: number }[] = [];
  const units: number[] = [];
  const DB = new Proxy(env.DB, {
    get(target, property) {
      if (property === "withSession")
        return (constraint: string) => {
          const session = target.withSession(constraint);
          return {
            prepare(sql: string) {
              const statement = session.prepare(sql);
              if (!sql.includes("AS external_ids_json")) return statement;
              return {
                bind: (...args: unknown[]) => {
                  const bound = statement.bind(...args);
                  const all = async () => {
                    const result = await bound.all();
                    reads.push({ sql, args, rows: result.meta.rows_read });
                    return result;
                  };
                  // Read the same single-lookup statement with all() to retain D1 metadata.
                  return { all, first: async () => (await all()).results[0] ?? null };
                },
              };
            },
          };
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const bindings = {
    ...env,
    DB,
    METERING: {
      writeDataPoint: (point: AnalyticsEngineDataPoint) => units.push(point.doubles![3]),
    },
  };
  const origin = `https://${crypto.randomUUID()}.test`;
  const request = (route: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${key}`);
    return router.handle(
      new Request(origin + route, { ...init, headers }),
      bindings,
      createExecutionContext(),
    );
  };
  await request("/v1/usage");
  units.length = 0;
  const singles = [];
  const singleStart = performance.now();
  for (const id of ids) {
    const single = await request(
      `/v1/games/external/${id.provider}/${encodeURIComponent(id.external_id)}`,
    );
    singles.push({
      id,
      single,
      payload: await single.json<{ data?: unknown; error?: { code: string } }>(),
    });
  }
  const singleMs = performance.now() - singleStart;
  expect(units.splice(0)).toEqual(Array<number>(100).fill(1));
  expect(reads).toHaveLength(100);
  const singleRows = reads.splice(0).reduce((sum, read) => sum + read.rows, 0);

  const batchStart = performance.now();
  const response = await request(path, post(JSON.stringify({ ids })));
  const body = await response.json();
  const batchMs = performance.now() - batchStart;
  expect(response.status).toBe(200);
  const expected = singles.map(({ id, single, payload }) => {
    if (single.status === 404) {
      expect(payload.error?.code).toBe("game_not_found");
      return { ...id, mapping: null, error: "game_not_found" };
    }
    expect(single.status).toBe(200);
    expect(single.headers.get("X-Read-Cache")).toBe("miss");
    return { ...id, mapping: payload.data };
  });
  expect(body).toEqual({ items: expected });
  expect(expected.find((item) => item.provider === "fanatical")?.mapping).toMatchObject({
    external_ids: { steam: ["8000"], gog: ["9000"], fanatical: ["game/8000"], igdb: ["1000"] },
    igdb_url: "https://www.igdb.com/games/batch-game-0",
  });
  expect(JSON.stringify(body)).not.toContain('"display"');
  expect(units).toEqual([1]);
  expect(reads).toHaveLength(1);
  const [{ sql, args, rows: batchRows }] = reads;
  expect(args).toHaveLength(1);
  expect(batchRows).toBeLessThan(singleRows);
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...args)
    .all<{ detail: string }>();
  const plan = results.map(({ detail }) => detail).join("\n");
  expect(plan).toMatch(/SEARCH ids USING PRIMARY KEY \(provider=\? AND external_id=\?\)/);
  expect(plan).toMatch(/SEARCH identity .*\(id=\?\)/);
  expect(plan).toMatch(/SEARCH canonical .*\(id=\?\)/);
  expect(plan).toContain("SEARCH game_external_ids USING INDEX game_external_ids_game");
  expect(plan).toMatch(/SEARCH games USING (COVERING )?INDEX games_merged_into \(merged_into=\?\)/);
  console.info("Mapping batch comparison (local D1):", {
    singleMs,
    batchMs,
    singleRows,
    batchRows,
  });

  const repeated = [ids[0], ids[3], { ...ids[0], external_id: ` ${ids[0].external_id} ` }, ids[0]];
  expect(await (await request(path, post(JSON.stringify({ ids: repeated })))).json()).toEqual({
    items: [
      expected[0],
      expected[3],
      { ...expected[0], external_id: repeated[2].external_id },
      expected[0],
    ],
  });
});
