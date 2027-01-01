import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it } from "vitest";
import {
  finishPsnReplay,
  psnCatalogStatements,
  psnDetailStatements,
  psnGridStatements,
} from "../src/catalog/psnlinks";
import { buildExport } from "../src/exports/storage";
import { migrate } from "./helpers";

beforeAll(migrate);
const db = env.DB;
const offers = ["A", "Z"].map((productId) => ({
  productId,
  status: "no_price" as const,
  meta: { kind: "game" as const, title: "Harbor", psnConceptId: "123" },
}));
const details = offers.flatMap((offer) =>
  psnDetailStatements(db, offer, { key: "detail", url: "https://fixture.invalid" }, "us", 1),
);

beforeEach(async () => {
  await db.batch([
    db.prepare("DELETE FROM mapping_export_guard"),
    db.prepare("DELETE FROM psn_product_grids"),
    db.prepare("DELETE FROM psn_product_concepts"),
    db.prepare("DELETE FROM game_external_ids"),
    db.prepare("DELETE FROM games"),
    db.prepare(`INSERT INTO games(id,slug,display_name,search_name,display_source,display_metadata)
      VALUES ('g','harbor','Harbor','harbor','igdb','{"platforms":["PlayStation 5"]}')`),
    db.prepare(
      "INSERT INTO game_external_ids(provider,external_id,game_id) VALUES ('psn','123','g')",
    ),
    db.prepare("INSERT INTO psn_concept_claims      VALUES ('g','123')"),
  ]);
});

it("discards a mixed PSN page and retries from the reconciled mappings", async () => {
  await db.batch([
    ...details,
    db.prepare(`
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<998)
      INSERT INTO game_external_ids(provider, external_id, game_id)
      SELECT 'psn', 'M'||n, 'g' FROM seq`),
  ]);
  const now = Date.now();
  const marker = "exports/v1/latest/mappings";
  const latest = async () => (await env.DATA.head(marker))?.customMetadata;
  expect(await buildExport(env, "mappings", now)).toMatchObject({
    result: "published",
    rows: 1001,
  });
  const old = await latest();
  const files = async () =>
    (await env.DATA.list({ prefix: "exports/v1/files/mappings/" })).objects.map(({ key }) => key);
  const before = await files();
  const conflict = psnGridStatements(
    db,
    offers.map((o) => ({ ...o, meta: { ...o.meta, title: "Other" } })),
    "us",
    3,
  );
  const prepare = (sql: string): D1PreparedStatement => {
    const statement = db.prepare(sql);
    if (!sql.includes("FROM game_external_ids ids")) return statement;
    return {
      bind: (...args: unknown[]) => ({
        all: async () => {
          const page = await statement.bind(...args).all();
          if (args[0] === "psn" && args[1] === "") {
            expect(page.results).toHaveLength(1000);
            expect(page.results[1]).toMatchObject({ store_product_id: "A" });
            await db.batch(conflict);
            expect(
              await db
                .prepare("SELECT count(*) AS total FROM game_external_ids WHERE psn_derived=1")
                .first("total"),
            ).toBe(0);
          }
          return page;
        },
      }),
    } as D1PreparedStatement;
  };
  const next = now + 21 * 3600000;
  const race = await buildExport({ ...env, DB: { prepare } as D1Database }, "mappings", next).catch(
    (error: Error) => error.message,
  );
  expect.soft(race).toBe("mapping_export_catalog_changed");
  expect.soft(await latest()).toEqual(old);
  expect.soft(await files()).toEqual(before);
  const retry = await buildExport(env, "mappings", next);
  const key = async () => `exports/v1/files/mappings/${(await latest())!.id}.ndjson`;
  const file = await key();
  const body = await (await env.DATA.get(file))!.text();
  expect.soft(body.match(/"store_product_id":"[AZ]"/g)).toBeNull();
  expect.soft(retry).toMatchObject({ result: "published", rows: 999 });
  await db.batch([start, ...conflict, ...psnGridStatements(db, offers, "us", 2)]);
  expect(await dirty()).toBe(0);
  expect(await buildExport(env, "mappings", next)).toEqual({ result: "already_ready" });
  expect(await key()).toBe(file);
});

const start = db.prepare(
  "INSERT OR REPLACE INTO mapping_export_guard(singleton,token) VALUES(1,'scan')",
);
const dirty = () => db.prepare("SELECT dirty FROM mapping_export_guard").first("dirty");
const remove = db.prepare("DELETE FROM game_external_ids WHERE provider='psn' AND psn_derived=1");

it("invalidates on detail, catalog restoration and replay completion but not redelivery", async () => {
  async function check(statements: D1PreparedStatement[]) {
    await db.batch([start, ...statements]);
    expect.soft(await dirty()).toBe(1);
    await db.batch([start, ...statements]);
    expect(await dirty()).toBe(0);
  }
  await check(details);
  await remove.run();
  await check(await psnCatalogStatements(db, [], ["g"], true, []));
  await db.batch([remove, db.prepare("INSERT INTO psn_claim_replay VALUES(1)")]);
  await check(finishPsnReplay(db));
});

it("guards legacy PSN writes atomically with one extra change per scan", async () => {
  await db.batch([...details, start]);
  await expect(
    db.batch([
      remove,
      db.prepare("INSERT INTO mapping_export_guard(singleton,token) VALUES(1,'duplicate')"),
    ]),
  ).rejects.toThrow();
  expect(await dirty()).toBe(0);
  const rename = db.prepare(
    "UPDATE game_external_ids SET external_id=? WHERE provider='psn' AND external_id='A'",
  );
  await rename.bind("A").run();
  expect(await dirty()).toBe(0);
  await rename.bind("B").run();
  expect.soft(await dirty()).toBe(1);
  await start.run();
  const { meta } = await remove.run();
  expect(meta.changes).toBe(3); // Two products plus one guard update.
  expect(await dirty()).toBe(1);
  await db.batch(details);
  expect((await remove.run()).meta.changes).toBe(2);
});
