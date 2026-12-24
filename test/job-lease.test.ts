import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import { acquireLease } from "../src/prices/lease";

const ROWS = 40_000;
const NOW = Date.parse("2026-12-24T01:00:00Z");
const HOUR = 3_600_000;
const db = env.UNMIGRATED_DB;
const queries = (migration: string) =>
  env.TEST_MIGRATIONS.find(({ name }) => name === migration)!.queries;
const original = queries("0003_prices.sql").find((sql) => sql.includes("CREATE TABLE job_lease"))!;
const rebuild = () => queries("0059_job_lease_single_write.sql").map((sql) => db.prepare(sql));
const written = (results: D1Result[]) =>
  results.reduce((sum, { meta }) => sum + meta.rows_written, 0);
const all = async (sql: string) => (await db.prepare(sql).all()).results;
const leases = () => all("SELECT name, leased_until FROM job_lease ORDER BY name");
const schema = () =>
  all("SELECT name, sql FROM sqlite_master WHERE tbl_name LIKE 'job_lease%' ORDER BY name");

// Even leases are held for another hour. Odd leases ended an hour ago.
beforeEach(async () => {
  await db.batch([
    db.prepare("DROP TABLE IF EXISTS job_lease"),
    db.prepare(original),
    db
      .prepare(`
        WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?1 - 1)
        INSERT INTO job_lease (name, leased_until)
        SELECT 'job:' || i, ?2 + CASE i % 2 WHEN 0 THEN ?3 ELSE -?3 END FROM n
      `)
      .bind(ROWS, NOW, HOUR),
  ]);
});

it("keeps every lease, copies each row once and stores a new lease with one write", async () => {
  const claim = (name: string) =>
    db.prepare("INSERT INTO job_lease (name, leased_until) VALUES (?, ?)").bind(name, NOW + HOUR);
  const before = await leases();
  expect(written([await claim("before").run()])).toBe(2);
  await db.prepare("DELETE FROM job_lease WHERE name = 'before'").run();

  const results = await db.batch(rebuild());

  // The copy is the cost. Changing the schema adds a few rows.
  expect(written(results)).toBeGreaterThanOrEqual(ROWS);
  expect(written(results)).toBeLessThan(ROWS + 200);
  expect(await leases()).toEqual(before);
  expect(written([await claim("after").run()])).toBe(1);
});

it("gives each lease one owner when claims compete with the rebuild", async () => {
  const claim = (name: string) =>
    Promise.all(Array.from({ length: 8 }, () => acquireLease(db, name, NOW, HOUR)));
  const [held, expired, fresh] = await Promise.all([
    claim("job:0"),
    claim("job:1"),
    claim("new"),
    db.batch(rebuild()),
  ]);
  const winners = (claims: boolean[]) => claims.filter(Boolean).length;
  expect([held, expired, fresh].map(winners)).toEqual([0, 1, 1]);
  const after = [await claim("job:2"), await claim("job:3"), await claim("new")];
  expect(after.map(winners)).toEqual([0, 1, 0]);
});

it("leaves the original table in place when the rebuild fails at any step", async () => {
  const before = { leases: await leases(), schema: await schema() };
  const steps = rebuild();
  for (let done = 1; done <= steps.length; done++) {
    await expect(
      db.batch([...steps.slice(0, done), db.prepare("INSERT INTO missing_table VALUES (1)")]),
    ).rejects.toThrow("missing_table");
    expect({ leases: await leases(), schema: await schema() }).toEqual(before);
  }
});
