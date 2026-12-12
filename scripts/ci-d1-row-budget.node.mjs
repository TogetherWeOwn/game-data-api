import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { measure } from "./ci-d1-row-budget.mjs";

async function migrations(files) {
  const directory = await mkdtemp(join(tmpdir(), "d1-budget-"));
  for (const [name, sql] of Object.entries(files)) await writeFile(join(directory, name), sql);
  return directory;
}

const fixtures = {
  "0001_a.sql": "CREATE TABLE a (id INTEGER PRIMARY KEY, v TEXT);",
  "0002_seed.sql": `INSERT INTO a (v) VALUES ${Array.from({ length: 500 }, (_, i) => `('row${i}')`).join(",")};`,
};

test("counts the rows every migration writes", async () => {
  const directory = await migrations(fixtures);
  const written = await measure({ directory, max: 10_000 });
  assert.ok(written >= 500 && written < 600, `${written}`);
});

test("fails loudly above the budget and names the migration", async () => {
  const directory = await migrations(fixtures);
  await assert.rejects(measure({ directory, max: 100 }), /0002_seed\.sql: local D1 seed used \d+ row writes\. The limit is 100\./);
});

test("counts only the pending migrations", async () => {
  const directory = await migrations(fixtures);
  const pending = "Migrations to be applied:\n0001_a.sql";
  const written = await measure({ directory, max: 100, pending });
  assert.ok(written < 100, `${written}`);
  await assert.rejects(measure({ directory, max: 100, pending: "0002_seed.sql" }), /limit is 100/);
});

test("refuses a pending list it cannot read or that names unknown migrations", async () => {
  const directory = await migrations(fixtures);
  await assert.rejects(measure({ directory, max: 100, pending: "table layout changed" }), /names no migration/);
  await assert.rejects(measure({ directory, max: 100, pending: "0099_missing.sql" }), /missing from/);
  assert.ok(await measure({ directory, max: 100, pending: "No migrations to apply!" }) < 100);
});

test("counts a fixture against the same budget", async () => {
  const directory = await migrations({ "0001_a.sql": fixtures["0001_a.sql"] });
  const fixture = join(directory, "fixture.sql");
  await writeFile(fixture, fixtures["0002_seed.sql"]);
  await assert.rejects(measure({ directory, max: 100, fixture }), /fixture\.sql: local D1 seed used/);
});
