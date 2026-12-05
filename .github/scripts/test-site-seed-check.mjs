import { readFile } from "node:fs/promises";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const directory = process.argv[2];
// Reserve the remaining write budget for bounded API and webhook proofs.
const maxSeedWrites = 4_000;
const migrations = await readD1Migrations(directory);
const local = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: "export default {}",
  d1Databases: ["DB"],
}));

try {
  const db = await local.getD1Database("DB");
  let written = 0;
  async function apply(statements, label) {
    const results = await db.batch(statements);
    written += results.reduce((total, { meta }) => total + meta.rows_written, 0);
    if (!Number.isSafeInteger(written) || written > maxSeedWrites) {
      throw new Error(`${label}: local D1 seed used ${written} row writes. The limit is ${maxSeedWrites}.`);
    }
  }

  await apply([db.prepare(`CREATE TABLE d1_migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`)], "Migration ledger");
  for (const { name, queries } of migrations) {
    await apply([
      ...queries.map(sql => db.prepare(sql)),
      db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(name),
    ], name);
  }
  if (process.env.AVAILABILITY_PROOF === "true") {
    const sql = await readFile("test/fixtures/catalog/release-availability.sql", "utf8");
    await apply(sql.split(";").filter(statement => statement.trim()).map(statement => db.prepare(statement)),
      "Release availability fixture");
  }
  console.log(`Local test-site D1 seed: ${written}/${maxSeedWrites} row writes.`);
} finally {
  await local.dispose();
}
