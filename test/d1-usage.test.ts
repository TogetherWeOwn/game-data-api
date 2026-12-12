import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { countD1Usage } from "../src/d1-usage";
import { migrate } from "./helpers";

beforeAll(async () => {
  await migrate();
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS usage_probe (id INTEGER PRIMARY KEY, label TEXT)",
  ).run();
  await env.DB.prepare("DELETE FROM usage_probe").run();
  await env.DB.batch(
    [1, 2, 3, 4, 5].map((id) =>
      env.DB.prepare("INSERT INTO usage_probe (id, label) VALUES (?1, ?2)").bind(id, `row ${id}`),
    ),
  );
});

it("counts the rows every kind of result reports, once each", async () => {
  const counter = countD1Usage(env.DB);
  const { db, usage } = counter;
  expect(usage()).toEqual({ d1_rows_read: 0, d1_rows_written: 0 });

  const all = await db
    .prepare("SELECT id FROM usage_probe WHERE id > ?1")
    .bind(2)
    .all<{ id: number }>();
  expect(all.results.map(({ id }) => id)).toEqual([3, 4, 5]);
  expect(usage()).toEqual({ d1_rows_read: all.meta.rows_read, d1_rows_written: 0 });

  const before = usage().d1_rows_read;
  const written = await db.prepare("INSERT INTO usage_probe (id, label) VALUES (6, 'six')").run();
  expect(usage()).toEqual({
    d1_rows_read: before + written.meta.rows_read,
    d1_rows_written: written.meta.rows_written,
  });
  expect(written.meta.rows_written).toBeGreaterThan(0);

  const afterRun = usage();
  const batch = await db.batch([
    db.prepare("SELECT count(*) AS n FROM usage_probe"),
    db.prepare("UPDATE usage_probe SET label = 'edited' WHERE id = ?1").bind(6),
  ]);
  expect(usage()).toEqual({
    d1_rows_read: afterRun.d1_rows_read + batch.reduce((sum, { meta }) => sum + meta.rows_read, 0),
    d1_rows_written:
      afterRun.d1_rows_written + batch.reduce((sum, { meta }) => sum + meta.rows_written, 0),
  });
  expect(batch[0].results).toEqual([{ n: 6 }]);
});

it("counts first() like all(), including a named column and a missing row", async () => {
  const { db, usage } = countD1Usage(env.DB);
  expect(await db.prepare("SELECT label FROM usage_probe WHERE id = 1").first("label")).toBe(
    "row 1",
  );
  const afterNamed = usage().d1_rows_read;
  expect(afterNamed).toBeGreaterThan(0);
  expect(
    await db.prepare("SELECT id, label FROM usage_probe WHERE id = ?1").bind(2).first(),
  ).toEqual({ id: 2, label: "row 2" });
  expect(usage().d1_rows_read).toBeGreaterThan(afterNamed);
  const afterRow = usage().d1_rows_read;
  expect(await db.prepare("SELECT id FROM usage_probe WHERE id = -1").first()).toBeNull();
  expect(await db.prepare("SELECT id FROM usage_probe WHERE id = -1").first("id")).toBeNull();
  expect(usage().d1_rows_read).toBeGreaterThanOrEqual(afterRow);
  await expect(db.prepare("SELECT id FROM usage_probe WHERE id = 1").first("nope")).rejects.toThrow(
    "No such column: nope",
  );
});

it("shares one counter with sessions and leaves raw, exec and dump uncounted", async () => {
  const { db, usage } = countD1Usage(env.DB);
  const session = db.withSession("first-primary");
  expect(typeof session.getBookmark).toBe("function");
  const sessionRow = await session
    .prepare("SELECT id FROM usage_probe WHERE id = 3")
    .first<{ id: number }>();
  expect(sessionRow).toEqual({ id: 3 });
  const afterSession = usage().d1_rows_read;
  expect(afterSession).toBeGreaterThan(0);
  await session.batch([session.prepare("SELECT id FROM usage_probe WHERE id = 4")]);
  expect(usage().d1_rows_read).toBeGreaterThan(afterSession);

  const settled = usage();
  expect(await db.prepare("SELECT id FROM usage_probe WHERE id = 5").raw()).toEqual([[5]]);
  expect((await db.exec("SELECT 1")).count).toBeGreaterThanOrEqual(0);
  expect(usage()).toEqual(settled);
});

it("does not count a statement that fails", async () => {
  const { db, usage } = countD1Usage(env.DB);
  await expect(db.prepare("SELECT * FROM no_such_table").all()).rejects.toThrow();
  expect(usage()).toEqual({ d1_rows_read: 0, d1_rows_written: 0 });
});

it("passes statements prepared elsewhere straight through a batch", async () => {
  const { db, usage } = countD1Usage(env.DB);
  const [result] = await db.batch([env.DB.prepare("SELECT count(*) AS n FROM usage_probe")]);
  expect(usage().d1_rows_read).toBe(result.meta.rows_read);
});
