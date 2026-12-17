import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CAPTURE_ROWS, mismatched, releaseStatements } from "./alert-recovery.mjs";

// capture rows as SNAPSHOT_SQL lists them: a reading's key fields, each part's length and, on part 0, its part count
const reading = (key, seqs, at = 1) =>
  seqs.map((seq, part) => ({
    seq,
    store: key.startsWith("x") ? "xbox" : "steam",
    region: "us",
    check_key: key,
    fetched_at: at,
    body_hash: key,
    part,
    size: 100 + part,
    parts: part === 0 ? seqs.length : null,
  }));
const wrangler = (rows) => [{ results: rows, success: true }];
// a Steam 3-part reading and an Xbox 2-part one in the starting export, then a private one and a reading after a gap
const start = [...reading("s1", [1, 2, 3]), ...reading("x1", [4, 5])];
const snapshot = [...start, ...reading("p1", [6]), ...reading("s2", [12, 13])];
// the hold began right after the starting export unless a test says otherwise
const problems = (taken, starting, ending, held = Math.max(0, ...starting.map(({ seq }) => seq))) =>
  mismatched(taken, starting, ending, held).problems;

test("exports that match the snapshot pass, with a gap and readings that arrived after it", () => {
  const later = [...snapshot, ...reading("x2", [14, 15])];
  assert.deepEqual(mismatched(wrangler(snapshot), start, later, 6), {
    problems: [],
    after: 5,
    through: 13,
  });
  assert.deepEqual(mismatched([], [], [], 0), { problems: [], after: 0, through: 0 });
});

test("an export that does not hold exactly the snapshot's rows is refused", () => {
  const last = snapshot.at(-1);
  // Engineering's cases: rows renumbered into the gap, a repeated seq, a substituted reading, a missing reading
  const renumbered = snapshot.map((row) => (row.seq > 6 ? { ...row, seq: row.seq - 5 } : row));
  assert.match(problems(snapshot, start, renumbered).join("\n"), /lacks seq 12.*\n.*lacks seq 13/);
  assert.deepEqual(problems([...snapshot, { ...last, part: 2 }], start, snapshot), [
    "the snapshot repeats seq 13",
  ]);
  const substituted = snapshot.map((row) => (row.seq === 13 ? { ...row, check_key: "z" } : row));
  assert.match(problems(snapshot, start, substituted).join(), /seq 13 differs/);
  const longer = snapshot.map((row) => (row.seq === 13 ? { ...row, size: 999 } : row));
  assert.match(problems(snapshot, start, longer).join(), /seq 13 differs/);
  assert.deepEqual(problems(snapshot, start, snapshot.slice(0, -2)), [
    "the ending export lacks seq 12, which the snapshot holds",
    "the ending export lacks seq 13, which the snapshot holds",
  ]);
});

test("a starting export that is not the ending export's prefix is refused", () => {
  assert.deepEqual(
    problems(
      snapshot,
      start.filter(({ seq }) => seq !== 2),
      snapshot,
    ),
    ["the starting export lacks seq 2, which the ending export holds"],
  );
  assert.match(problems(snapshot.slice(0, 5), snapshot, snapshot).join(), /past the snapshot's 5/);
  assert.deepEqual(problems(snapshot, start.slice(0, 4), snapshot), [
    'reading ["xbox","us","x1",1,"x1"] is split by the starting export\'s last seq 4',
  ]);
});

test("a starting export must come before the hold, and the snapshot after it", () => {
  // a reading between the hold and the starting export would be held and never replayed
  assert.deepEqual(problems(snapshot, start, snapshot, 4), [
    "the starting export reaches seq 5, past seq 4 where the hold began",
  ]);
  assert.deepEqual(problems(snapshot.slice(0, 6), start, snapshot, 12), [
    "the snapshot ends at seq 6, before the hold began",
  ]);
  assert.deepEqual(problems(snapshot, start, snapshot, null), ["the hold output needs held_after"]);
});

test("a reading missing or repeating a part is refused", () => {
  const withoutTail = snapshot.filter(({ seq }) => seq !== 2);
  assert.match(problems(withoutTail, [], withoutTail).join(), /"s1".* has parts \[0,2\] of 3/);
  const withoutHead = snapshot.filter(({ seq }) => seq !== 4);
  assert.match(
    problems(withoutHead, [], withoutHead).join(),
    /"x1".* has parts \[1\] of an unknown count/,
  );
  const repeated = [...snapshot, { ...snapshot[1], seq: 20 }];
  assert.match(problems(repeated, [], repeated).join(), /"s1".* has parts \[0,1,1,2\] of 3/);
});

test("capture at its cap is refused, as K20 found it at 20008", () => {
  const capped = [...snapshot, ...reading("s3", [19_999, 20_008])];
  assert.deepEqual(problems(capped, start, capped), [
    "capture is at its cap: seq 20008 >= 20000, so later readings were not captured",
  ]);
  assert.deepEqual(problems(reading("s3", [CAPTURE_ROWS - 1]), [], reading("s3", [19_999])), []);
});

test("release SQL covers only the replayed readings and refuses a drop from any other", () => {
  const drop = {
    store: "xbox",
    region: "us",
    product_id: "9N1",
    currency: "USD",
    game_id: "",
    product_slug: null,
    previous_minor: 2000,
    final_minor: 1000,
    observed_at: 5,
  };
  const replayed = [["xbox", "us", 5]];
  const sql = releaseStatements({ replayed, drops: [drop] }).join("\n");
  assert.match(sql, /json_each\('\[\["xbox","us",5\]\]'\) r/);
  assert.doesNotMatch(sql, /price_input_capture/);
  assert.throws(
    () => releaseStatements({ replayed, drops: [{ ...drop, observed_at: 6 }] }),
    /not from a replayed reading/,
  );
  // nothing replayed deletes nothing: an empty replay cannot release or discard a held drop
  assert.deepEqual(releaseStatements({ replayed: [], drops: [] }), []);
});

test("release takes exports, never a written replay result", () => {
  const dir = mkdtempSync(join(tmpdir(), "alert-recovery-"));
  const file = (name, value) => {
    writeFileSync(join(dir, name), JSON.stringify(value));
    return join(dir, name);
  };
  const script = join(import.meta.dirname, "alert-recovery.mjs");
  const replay = file("replay.json", { after: 0, through: 13, drops: [] });
  const taken = file("snapshot.json", wrangler(snapshot));
  const hold = file("hold.json", [wrangler([]), ...wrangler([{ held_after: 5 }])]);
  for (const args of [
    ["release", replay, file("parts.json", wrangler(snapshot)), hold, taken],
    ["release", replay, file("parts.json", wrangler(snapshot)), taken],
    ["complete", file("parts.json", wrangler(snapshot)), taken],
    ["parts"],
  ]) {
    const run = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    assert.notEqual(run.status, 0, run.stdout);
    assert.equal(run.stdout, "");
  }
});
