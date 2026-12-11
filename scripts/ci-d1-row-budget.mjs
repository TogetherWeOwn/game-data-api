import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

export async function measure({ directory, pending, fixture, max }) {
  const names =
    pending === undefined
      ? undefined
      : new Set(pending.match(/[0-9]{4}_[A-Za-z0-9_.-]+\.sql/g) ?? []);
  const migrations = await readD1Migrations(directory);
  if (names) {
    if (names.size === 0 && !/no migrations/i.test(pending)) {
      throw new Error("--pending names no migration and does not say there are none to apply.");
    }
    const known = new Set(migrations.map(({ name }) => name));
    const unknown = [...names].filter((name) => !known.has(name));
    if (unknown.length > 0)
      throw new Error(
        `--pending names migrations missing from ${directory}: ${unknown.join(", ")}`,
      );
  }
  const local = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default {}",
      d1Databases: ["DB"],
    }),
  );
  try {
    const db = await local.getD1Database("DB");
    let written = 0;
    async function apply(statements, label, counted = true) {
      const results = await db.batch(statements);
      if (!counted) return;
      written += results.reduce((total, { meta }) => total + meta.rows_written, 0);
      if (!Number.isSafeInteger(written) || written > max) {
        throw new Error(`${label}: local D1 seed used ${written} row writes. The limit is ${max}.`);
      }
    }

    await apply(
      [
        db.prepare(`CREATE TABLE d1_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`),
      ],
      "Migration ledger",
    );
    for (const { name, queries } of migrations) {
      await apply(
        [
          ...queries.map((sql) => db.prepare(sql)),
          db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(name),
        ],
        name,
        names === undefined || names.has(name),
      );
    }
    if (fixture) {
      const sql = await readFile(fixture, "utf8");
      await apply(
        sql
          .split(";")
          .filter((statement) => statement.trim())
          .map((statement) => db.prepare(statement)),
        fixture,
      );
    }
    return written;
  } finally {
    await local.dispose();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { max: { type: "string" }, pending: { type: "string" }, fixture: { type: "string" } },
  });
  const max = Number(values.max);
  if (positionals.length !== 1 || !Number.isSafeInteger(max) || max <= 0) {
    console.error(
      "Usage: ci-d1-row-budget.mjs <migrations-dir> --max <rows> [--pending <text>] [--fixture <file.sql>]",
    );
    process.exit(2);
  }
  try {
    const written = await measure({
      directory: positionals[0],
      pending: values.pending,
      fixture: values.fixture,
      max,
    });
    console.log(`Local D1 seed: ${written}/${max} row writes.`);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
