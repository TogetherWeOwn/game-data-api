import assert from "node:assert/strict";
import { test } from "node:test";
import { signedHeaders } from "./ingest-signature.mjs";

const sign = (url) =>
  signedHeaders("test-collector-key", new URL(url), "epic", 1_796_212_800_000, '{"type":"due"}');

// The Worker's side of this vector is in test/ingest-signature.test.ts.
test("signs the request's host, time, store and body", () => {
  assert.deepEqual(sign("https://staging.test/v1/ingest/epic"), {
    "content-type": "application/json",
    "x-gda-timestamp": "1796212800000",
    "x-gda-content-sha256": "a24d4939f39e6d07d4bee658ec669f25604bbc8d787e4de81ae947f0a89cd8b3",
    "x-gda-signature": "636121e3606e94a566d2ae1c0f60d2ae1673ca94f8ecc31aa7e67fa024f1f7fc",
  });
});

test("the same key signs differently for another host", () => {
  const [staging, production] = ["https://staging.test", "https://production.test"].map(
    (url) => sign(url)["x-gda-signature"],
  );
  assert.notEqual(staging, production);
});
