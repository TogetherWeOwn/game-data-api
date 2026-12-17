import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CAPTURE_ROWS, incomplete, releaseStatements } from "./alert-recovery.mjs";

// parts rows as PARTS_SQL lists them: a reading is its key fields, its parts and, on part 0, how many it has
const reading = (key, seqs, parts = seqs.length) =>
  seqs.map((seq, part) => ({
    seq,
    store: key.startsWith("x") ? "xbox" : "steam",
    region: "us",
    check_key: key,
    fetched_at: 1,
    body_hash: key,
    part,
    parts: part === 0 ? parts : null,
  }));
const wrangler = (rows) => [{ results: rows, success: true }];
const snapshot = (max_seq, row_count) => wrangler([{ max_seq, row_count }]);
// a Steam 3-part reading, an Xbox 2-part one, a private one, then a gap from seq 7 to 12
const complete = [
  ...reading("s1", [1, 2, 3]),
  ...reading("x1", [4, 5]),
  ...reading("p1", [6]),
  ...reading("s2", [12]),
];

test("an export with every counted row and whole readings passes, gaps and later rows included", () => {
  assert.deepEqual(incomplete(wrangler(complete), snapshot(12, 7)), []);
  // taken after the snapshot, the export also holds a later reading, which is cut off at the snapshot's MAX(seq)
  assert.deepEqual(incomplete(complete.concat(reading("x2", [13, 14])), snapshot(12, 7)), []);
  assert.deepEqual(incomplete([], snapshot(0, 0)), []);
});

test("an export cut at a whole reading is refused against the snapshot", () => {
  const prefix = complete.filter(({ seq }) => seq <= 6);
  assert.deepEqual(incomplete(prefix, snapshot(6, 6)), []);
  assert.deepEqual(incomplete(prefix, snapshot(12, 7)), [
    "the export holds 6 capture rows up to seq 12, the snapshot counted 7",
  ]);
});

test("a missing or repeated part is refused", () => {
  const withoutTail = complete.filter(({ seq }) => seq !== 2);
  assert.match(incomplete(withoutTail, snapshot(12, 6)).join(), /"s1".* has parts \[0,2\] of 3/);
  const withoutHead = complete.filter(({ seq }) => seq !== 4);
  assert.match(
    incomplete(withoutHead, snapshot(12, 6)).join(),
    /"x1".* has parts \[1\] of an unknown count/,
  );
  const repeated = [...complete, { ...complete[1], seq: 11 }];
  assert.match(incomplete(repeated, snapshot(12, 8)).join(), /"s1".* has parts \[0,1,1,2\] of 3/);
});

test("capture at its cap is refused, as K20 found it: a cut at 19999 with live MAX 20008", () => {
  const filler = Array.from({ length: 19_999 }, (_, i) => reading(`p${i}`, [i + 1])[0]);
  assert.deepEqual(incomplete(filler, snapshot(CAPTURE_ROWS - 1, CAPTURE_ROWS - 1)), []);
  assert.deepEqual(incomplete(filler, snapshot(20_008, 20_007)), [
    "capture is at its cap: MAX(seq) 20008 >= 20000, so later readings were not captured",
    "the export holds 19999 capture rows up to seq 20008, the snapshot counted 20007",
  ]);
  assert.throws(
    () => releaseStatements({ after: 0, through: CAPTURE_ROWS, drops: [] }),
    /at its cap/,
  );
  assert.deepEqual(incomplete([], [{ results: [{}] }]), [
    "the snapshot needs max_seq and row_count",
  ]);
});

test("release writes SQL only for a replay that ran through a complete snapshot", () => {
  const dir = mkdtempSync(join(tmpdir(), "alert-recovery-"));
  const file = (name, value) => {
    writeFileSync(join(dir, name), JSON.stringify(value));
    return join(dir, name);
  };
  const parts = file("parts.json", wrangler(complete));
  const run = (replay, taken) =>
    spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, "alert-recovery.mjs"),
        "release",
        file("replay.json", replay),
        parts,
        file("snapshot.json", taken),
      ],
      { encoding: "utf8" },
    );
  const ok = run({ after: 6, through: 12, drops: [] }, snapshot(12, 7));
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^DELETE FROM price_alert_drops/);
  const behind = run({ after: 0, through: 6, drops: [] }, snapshot(12, 7));
  assert.equal(behind.status, 1);
  assert.equal(behind.stdout, "");
  assert.match(behind.stderr, /the replay ran through seq 6, the snapshot's MAX\(seq\) is 12/);
  const cut = run({ after: 0, through: 12, drops: [] }, snapshot(12, 8));
  assert.equal(cut.status, 1);
  assert.match(cut.stderr, /holds 7 capture rows up to seq 12, the snapshot counted 8/);
});
