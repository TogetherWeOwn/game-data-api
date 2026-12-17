import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CAPTURE_ROWS, mismatched, releaseStatements, startOf } from "./alert-recovery.mjs";

// a starting export as wrangler writes it, holding capture seq 1 to 5
const exported = [1, 2, 3, 4, 5]
  .map(
    (seq) =>
      `INSERT INTO "price_input_capture" ("seq","store","reading") VALUES(${seq},'steam','{}');`,
  )
  .join("\n");
const start = startOf(exported);
const hold = {
  token: "a1",
  start_sha: start.sha,
  start_after: 5,
  held_after: 6,
  lifted_through: null,
};
// capture rows as SNAPSHOT_SQL lists them, each with its hold
const reading = (key, seqs, finalMinor = 1100, at = 1) =>
  seqs.map((seq, part) => ({
    ...hold,
    seq,
    store: key.startsWith("x") ? "xbox" : "steam",
    region: "us",
    check_key: key,
    fetched_at: at,
    body_hash: key,
    part,
    reading: JSON.stringify(
      part === 0 ? { parts: seqs.length, offers: [{ finalMinor }] } : { offers: [{ finalMinor }] },
    ),
  }));
const wrangler = (rows) => [{ results: rows, success: true }];
// a private reading before the hold, then a Steam 3-part reading and, after a gap, an Xbox 2-part one under it
const snapshot = [...reading("p1", [6]), ...reading("s1", [7, 8, 9]), ...reading("x1", [14, 15])];
const problems = (taken, ending, starting = start) => mismatched(taken, ending, starting).problems;

test("an ending export that matches the snapshot passes, with a gap and readings that arrived after it", () => {
  const later = [...snapshot, ...reading("x2", [16])];
  assert.deepEqual(mismatched(wrangler(snapshot), later, start), {
    problems: [],
    after: 5,
    through: 15,
    held: 6,
  });
  // lifted: the replay ends where the hold did, whatever came after
  const lifted = [...snapshot, ...reading("x2", [16])].map((row) => ({
    ...row,
    lifted_through: 15,
  }));
  assert.equal(mismatched(lifted, lifted, start).through, 15);
});

test("a reading changed at equal length, in any part, is refused", () => {
  // Engineering's case: finalMinor 1100 became 1000, same length, same identity
  const cheaper = snapshot.map((row) =>
    row.seq === 8 ? { ...row, reading: row.reading.replace("1100", "1000") } : row,
  );
  assert.equal(cheaper[2].reading.length, snapshot[2].reading.length);
  assert.deepEqual(problems(snapshot, cheaper), [
    "seq 8 differs between the snapshot and the ending export",
  ]);
  const renumbered = snapshot.map((row) => (row.seq > 9 ? { ...row, seq: row.seq - 4 } : row));
  assert.match(problems(snapshot, renumbered).join("\n"), /lacks seq 14.*\n.*lacks seq 15/);
  assert.deepEqual(problems([...snapshot, snapshot.at(-1)], snapshot), [
    "the snapshot repeats seq 15",
  ]);
  assert.deepEqual(problems(snapshot, snapshot.slice(0, -2)), [
    "the ending export lacks seq 14, which the snapshot holds",
    "the ending export lacks seq 15, which the snapshot holds",
  ]);
});

test("evidence from another hold, another run or another state of the hold is refused", () => {
  // the two genuine holds swapped: same counters, different hold
  const other = snapshot.map((row) => ({ ...row, token: "b2" }));
  assert.match(
    problems(snapshot, other).join(),
    /taken under hold .*"b2".*the snapshot under .*"a1"/,
  );
  // an ending export from before the hold was lifted, with the last snapshot from after
  const lifted = snapshot.map((row) => ({ ...row, lifted_through: 15 }));
  assert.match(problems(lifted, snapshot).join(), /taken under hold/);
  assert.equal(problems(snapshot, [])[0], "the ending export holds no hold");
  assert.deepEqual(problems([], snapshot), ["the snapshot lists no hold"]);
  // a starting export changed at equal length, or another one with the same last seq
  for (const text of [exported.replace("'{}'", "'[]'"), exported.replace("steam", "xbox")])
    assert.match(
      problems(snapshot, snapshot, startOf(text)).join(),
      /is not the one hold a1 records/,
    );
});

test("a reading missing or repeating a part is refused", () => {
  const withoutTail = snapshot.filter(({ seq }) => seq !== 8);
  assert.match(problems(withoutTail, withoutTail).join(), /"s1".* has parts \[0,2\] of 3/);
  const withoutHead = snapshot.filter(({ seq }) => seq !== 14);
  assert.match(
    problems(withoutHead, withoutHead).join(),
    /"x1".* has parts \[1\] of an unknown count/,
  );
  const repeated = [...snapshot, { ...snapshot[2], seq: 20 }];
  assert.match(problems(repeated, repeated).join(), /"s1".* has parts \[0,1,1,2\] of 3/);
});

test("capture at its cap is refused, as K20 found it at 20008", () => {
  const capped = [...snapshot, ...reading("s3", [19_999, 20_008])];
  assert.deepEqual(problems(capped, capped), [
    "capture is at its cap: seq 20008 >= 20000, so later readings were not captured",
  ]);
  const under = reading("s3", [CAPTURE_ROWS - 1]);
  assert.deepEqual(problems(under, under), []);
});

test("release SQL covers only the replayed readings and refuses a movement from any other", () => {
  const move = {
    store: "xbox",
    region: "us",
    product_id: "9N1",
    currency: "USD",
    previous_minor: 2000,
    final_minor: 1000,
    observed_at: 5,
  };
  const replayed = [["xbox", "us", 5]];
  const sql = releaseStatements({ replayed, movements: [move] }).join("\n");
  assert.match(sql, /json_each\('\[\["xbox","us",5\]\]'\) r/);
  assert.doesNotMatch(sql, /price_input_capture/);
  // the game, slug and covering alert come from production when the file is applied, never from the replay
  assert.doesNotMatch(sql, /game_id"|product_slug"/);
  assert.match(sql, /FROM price_alerts a/);
  assert.throws(
    () => releaseStatements({ replayed, movements: [{ ...move, observed_at: 6 }] }),
    /not from a replayed reading/,
  );
  // nothing replayed deletes nothing: an empty replay cannot release or discard a held drop
  assert.deepEqual(releaseStatements({ replayed: [], movements: [] }), []);
});

test("release takes exports and a snapshot, never a written replay result or a hold output", () => {
  const dir = mkdtempSync(join(tmpdir(), "alert-recovery-"));
  const file = (name, value) => {
    writeFileSync(join(dir, name), JSON.stringify(value));
    return join(dir, name);
  };
  const script = join(import.meta.dirname, "alert-recovery.mjs");
  const replay = file("replay.json", { after: 0, through: 13, drops: [] });
  const taken = file("snapshot.json", wrangler(snapshot));
  const held = file("hold.json", [wrangler([]), ...wrangler([{ held_after: 5 }])]);
  for (const args of [
    ["release", replay, taken, held, taken],
    ["release", replay, taken],
    ["hold", "no starting export"],
    ["complete", taken, taken],
  ]) {
    const run = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    assert.notEqual(run.status, 0, run.stdout);
    assert.equal(run.stdout, "");
  }
});
