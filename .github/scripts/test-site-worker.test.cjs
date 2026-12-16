// The test-site wrapper's /__shadow/refresh: an accepted product ID is queued and reaches the Worker's price refresh;
// any other is refused with 400 and queues nothing. The Worker bundle is a stub that records what it refreshed.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { cpSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");

const ADMIN = "test-admin-token";
const cases = [
  ["a product ID", "990001", true],
  ["the longest product ID", "9999999999", true],
  ["a number", 990001, false],
  ["an array of a string", ["990001"], false],
  ["an array of a number", [990001], false],
  ["no product ID", undefined, false],
  ["null", null, false],
  ["a leading zero", "0990001", false],
  ["zero", "0", false],
  ["letters", "99a001", false],
  ["an empty string", "", false],
  ["eleven digits", "12345678901", false],
  ["a trailing newline", "990001\n", false],
];

test("the wrapper's refresh accepts only a product ID string, and every accepted one is refreshed", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "test-site-worker-"));
  const fetch = globalThis.fetch; // the wrapper installs its fakes as the global fetch
  t.after(() => {
    globalThis.fetch = fetch;
    rmSync(dir, { recursive: true, force: true });
  });
  cpSync(path.join(__dirname, "test-site-worker.mjs"), path.join(dir, "test-site-worker.mjs"));
  writeFileSync(
    path.join(dir, "index.js"),
    "export default { queue: async (batch, env) => { for (const m of batch.messages) env.refreshed.push(m.body.productIds); } };\n",
  );
  const { default: wrapper } = await import(path.join(dir, "test-site-worker.mjs"));

  for (const [name, productId, accepted] of cases)
    await t.test(name, async () => {
      const sent = [];
      const env = {
        TEST_SITE_ALERT_SHADOW: "on",
        TEST_SITE_PRICE_ALERT_PROOF: "on",
        ADMIN_TOKEN_SHA256: createHash("sha256").update(ADMIN).digest("hex"),
        REFRESH_QUEUE: { send: async (message) => sent.push(message) },
        refreshed: [],
      };
      const response = await wrapper.fetch(
        new Request("https://ts.example.invalid/__shadow/refresh", {
          method: "POST",
          headers: { Authorization: `Bearer ${ADMIN}` },
          body: JSON.stringify(productId === undefined ? {} : { productId }),
        }),
        env,
        {},
      );
      let acked = 0;
      const messages = sent.map((body) => ({ body, ack: () => (acked += 1) }));
      await wrapper.queue({ queue: "ts-game-data-api-x-refresh", messages }, env, {});
      assert.deepEqual(
        { status: response.status, queued: sent.length, refreshed: env.refreshed, acked },
        accepted
          ? { status: 200, queued: 1, refreshed: [[productId]], acked: 0 }
          : { status: 400, queued: 0, refreshed: [], acked: 0 },
      );
    });
});
