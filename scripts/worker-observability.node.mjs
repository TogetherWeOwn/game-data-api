import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("Workers Issues is enabled at the top level with no production override", () => {
  const config = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
  assert.equal(config.env.production.observability, undefined);
  assert.deepEqual(config.observability, {
    enabled: true,
    redact_query_string: true,
    issues: { enabled: true },
    logs: { enabled: true, invocation_logs: true, head_sampling_rate: 1 },
    traces: { enabled: true, head_sampling_rate: 1 },
  });
});

test("Workers Issues requires Wrangler 4.134.0 or newer", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const version = pkg.devDependencies.wrangler;
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const [major, minor] = version.split(".").map(Number);
  assert.ok(major > 4 || (major === 4 && minor >= 134), `Unsupported Wrangler ${version}`);
});
