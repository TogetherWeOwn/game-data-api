import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { runInThisContext } from "node:vm";
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import benchmark from "../evidence/popularity-ranking/benchmark.mjs?raw";
import { AT, HOUR, NOW } from "../evidence/popularity-ranking/snapshot.mjs";
import { snapshotBlend } from "../src/global/blend";
import { migrate } from "./helpers";

// Vitest runs inside workerd. Run the CLI in process with local D1 bindings in
// place of the archived revisions, SQLite files and child Worker processes.
const [program, dispatch] = benchmark.split("if (import.meta.main)");
const run =
  runInThisContext(`(async ({ assert, createHash, join, resolve, AT, process, console, fixture }) => {
  const here = ".", mkdirSync = () => {}, SharedArrayBuffer = ArrayBuffer;
  ${program.slice(program.indexOf("const root =")).replace(/^export /gm, "")}
  ({ schema, finish, prepare, start } = fixture);
  ${dispatch}
})`);

const databases = { base: env.DB, next: env.UNMIGRATED_DB };

async function compare(lag) {
  for (const db of Object.values(databases)) {
    await db.batch([
      db.prepare("DROP TRIGGER IF EXISTS rerank"),
      db.prepare("DELETE FROM global_blend"),
      db.prepare("DELETE FROM global_blend_meta"),
      db.prepare("DELETE FROM job_lease"),
    ]);
    await snapshotBlend(db, () => NOW - HOUR, AT - HOUR, {});
  }

  // A candidate migration can re-rank an hour when the rebuild writes its metadata.
  await databases.next
    .prepare(`CREATE TRIGGER rerank AFTER INSERT ON global_blend_meta BEGIN
    UPDATE global_blend SET rank = rank + 2 WHERE at = NEW.at - ${lag};
    UPDATE global_blend SET rank = 5 - rank WHERE at = NEW.at - ${lag};
  END`)
    .run();

  const fixture = {
    schema: () => ({ close() {} }),
    finish() {},
    prepare: () => ({ lists: {} }),
    start(option) {
      const db = databases[option];
      return {
        stop() {},
        async send({ op, sql }) {
          if (op === "lists") return;
          if (op === "full") return snapshotBlend(db, () => NOW, AT, {});
          const rows = await db.batch(sql.map((query) => db.prepare(query)));
          return { answer: rows.map(({ results }) => results) };
        },
      };
    },
  };
  const argv = ["node", "benchmark.mjs", "parity", "--options", "next,base", "--edges", "0"];
  const output = [];
  const console = { log: (line) => output.push(JSON.parse(line)), error() {} };
  let rejected = false;
  try {
    await run({ assert, createHash, join, resolve, AT, process: { argv }, console, fixture });
  } catch (error) {
    if (error.message !== "stored rankings differ") throw error;
    rejected = true;
  }

  async function order(db) {
    const { results } = await db
      .prepare("SELECT steam_appid FROM global_blend ORDER BY at, rank")
      .all();
    return results.map((row) => row.steam_appid);
  }
  expect(await order(databases.base)).toEqual([11, 22, 11, 22]);
  expect(await order(databases.next)).toEqual(lag ? [22, 11, 11, 22] : [11, 22, 22, 11]);
  const standard = output.find((row) => row.result === "standard");
  expect(standard).toMatchObject({
    seed: 1,
    places: 2,
    differences: { base: 0, next: Number(rejected) },
  });
  return { differences: standard.differences.next, rejected };
}

let current;
let previous;
// Keep setup and verification of both swaps outside the expected failure.
beforeAll(async () => {
  await migrate();
  await applyD1Migrations(databases.next, env.TEST_MIGRATIONS);
  for (const db of Object.values(databases)) {
    await db
      .prepare(`INSERT INTO global_app (appid, sampled_at, peak_24h)
      VALUES (11, ?1, 200), (22, ?1, 100)`)
      .bind(AT - HOUR)
      .run();
  }
  current = await compare(0);
  previous = await compare(HOUR);
});

it("standard parity rejects a candidate that swaps the current hour's ranks", () => {
  expect(current).toEqual({ differences: 1, rejected: true });
});

it("bug e3b61d75: standard parity rejects a candidate that swaps only the previous hour's ranks", () => {
  expect(previous).toEqual({ differences: 1, rejected: true });
});
