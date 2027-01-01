import assert from "node:assert/strict";
import test from "node:test";
import { tlsPolicyError } from "./pqc-policy.mjs";

const stdout = "scripts/pqc-release-check.mjs\0";
test("the release check needs a complete Git tree", () => {
  assert.equal(tlsPolicyError({ status: 0, stdout }), null);
  for (const tree of [
    { status: 1, stdout },
    { status: 0, stdout: "" },
    { status: 0, stdout: stdout + "truncated" },
    { status: 0, stdout: "other/" + stdout },
    { status: null, stdout: null },
  ])
    assert.ok(tlsPolicyError(tree));
});

test("native dependencies need separate TLS evidence", () => {
  assert.equal(tlsPolicyError({ status: 0, stdout: stdout + "kit/dockerfiles/index.md\0" }), null);
  for (const path of [
    "Cargo.lock",
    "lib/Cargo.toml",
    "src/lib.rs",
    "Dockerfile",
    "kit/Dockerfile.dev",
    "kit/worker.Dockerfile",
    "kit/worker.Dockerfile.release",
    "kit/Dockerfile-release",
    "kit/worker_DOCKERFILE.release",
  ]) {
    assert.ok(tlsPolicyError({ status: 0, stdout: stdout + path + "\0" }), path);
  }
});
