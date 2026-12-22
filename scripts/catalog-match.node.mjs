// The claims of docs/evidence/catalog-match.md that do not depend on the speed of the machine.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { labels } from "./benchmark-catalog-match.mjs";
import { buildWorld, judge } from "./catalog-match-world.mjs";

const script = join(import.meta.dirname, "benchmark-catalog-match.mjs");

test("an answer is judged against its label", () => {
  const known = { means: ["igdb:1"], known: true };
  assert.equal(judge(known, ["igdb:1", "steam:9"]), "right");
  assert.equal(judge(known, ["igdb:2"]), "false");
  assert.equal(judge(known, []), "missed");
  assert.equal(judge({ ...known, known: false }, []), "held");
  assert.equal(judge({ ...known, known: false }, ["igdb:2"]), "false");
  assert.equal(judge({ means: [], known: true }, []), "right");
  assert.equal(judge({ means: [], known: true }, ["igdb:1"]), "false");
});

test("a seed gives the same catalog and pages every time", () => {
  const [one, two] = [1, 1].map((seed) => buildWorld({ seed, size: 3000 }));
  assert.deepEqual(one.igdb, two.igdb);
  assert.deepEqual(one.page("hard", 0), two.page("hard", 0));
  assert.notDeepEqual(buildWorld({ seed: 2, size: 3000 }).igdb, one.igdb);
});

test("every prototype gives the answer of src/ for every case labeled by hand", async () => {
  const options = ["base", "batch", "batch-index", "memory"];
  const results = await labels({ options, write: () => {} });
  for (const option of options) assert.deepEqual(results[option], results.base, option);
  assert.ok(Object.keys(results.base.answers).length > 50);
});

test("every prototype gives the answer of src/ for store pages, odd hints, failed reads and a changed catalog", () => {
  const work = mkdtempSync(join(tmpdir(), "catalog-match-"));
  try {
    const run = (command, ...more) =>
      execFileSync(
        process.execPath,
        [script, command, "--seed", "1", "--size", "3000", "--work", work, ...more],
        { encoding: "utf8" },
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    run("prepare");
    const lines = run("identity", "--pages", "2");
    const named = (name) => lines.find((line) => line.result === name);
    for (const name of ["pages", "odd hints"])
      assert.deepEqual(Object.values(named(name).different), [0, 0, 0, 0], name);
    assert.ok(Object.values(named("failed reads").rejected).every((count) => count > 0));
    assert.ok(named("changed catalog").moved > 0);
    assert.deepEqual(Object.values(named("changed catalog").same), [true, true, true, true]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
