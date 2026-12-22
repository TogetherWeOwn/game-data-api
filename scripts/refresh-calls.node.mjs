import assert from "node:assert/strict";
import test from "node:test";
import { judge } from "./refresh-calls-judge.mjs";

const call = (n, more) => ({
  n,
  at: n * 100,
  arrived: n * 100 + 50,
  valid: true,
  lost: false,
  due: 0,
  covers: ["steam|us|10"],
  cause: "first",
  ...more,
});
const verdicts = (...calls) =>
  judge(calls.map((more, n) => call(n + 1, more))).map(({ redundant, cause }) =>
    redundant ? cause : "necessary",
  );

test("the first call is necessary and a repeat has the cause of its delivery", () => {
  assert.deepEqual(verdicts({}, { cause: "late" }, { cause: "save" }), [
    "necessary",
    "late",
    "save",
  ]);
});

test("a repeat is redundant while the first call still runs", () => {
  const [, second] = judge([call(1, { arrived: 900 }), call(2, { cause: "concurrent" })]);
  assert.deepEqual(second, {
    redundant: true,
    cause: "concurrent",
    overlapped: true,
    answered: 900,
  });
});

test("an answer from before the due time covers nothing, and one at the due time does", () => {
  assert.deepEqual(verdicts({}, { due: 151 }), ["necessary", "necessary"]);
  assert.deepEqual(verdicts({}, { due: 150 }), ["necessary", "schedule"]);
});

test("a failed or lost answer covers nothing", () => {
  assert.deepEqual(verdicts({ valid: false }, { cause: "part" }), ["necessary", "necessary"]);
  assert.deepEqual(verdicts({ lost: true }, { cause: "killed" }), ["necessary", "necessary"]);
});

test("a failed call is redundant too when an answer was already there", () => {
  assert.deepEqual(verdicts({}, { valid: false, cause: "late" }), ["necessary", "late"]);
});

test("a call is necessary as soon as one of its products has no answer", () => {
  assert.deepEqual(
    verdicts({ covers: ["a"] }, { covers: ["a", "b"] }, { covers: ["b", "a"], cause: "tick" }),
    ["necessary", "necessary", "tick"],
  );
});

test("a first delivery behind its own copy counts for the copy, and without one for the plan", () => {
  assert.deepEqual(verdicts({ cause: "concurrent" }, {}), ["necessary", "concurrent"]);
  assert.deepEqual(verdicts({}, {}), ["necessary", "schedule"]);
});
