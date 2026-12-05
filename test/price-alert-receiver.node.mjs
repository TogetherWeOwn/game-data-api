import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { PRICE_ALERT_INBOX_SCHEMA, PRICE_ALERT_RECEIVER } from "../src/site/price-alert-example.ts";

const { default: receiver } = await import(`data:text/javascript;base64,${Buffer.from(PRICE_ALERT_RECEIVER).toString("base64")}`);
const origin = "https://receiver.example";
const secret = "example signing secret";
const id = "evt_test";
const ruleId = "rule_test";
const payload = Buffer.from(`{ "type": "price.drop", "id": "${id}", "alertId": "${ruleId}", "title": "モンスターハンター" }\n`);

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(PRICE_ALERT_INBOX_SCHEMA);
  return {
    db,
    env: {
      GDA_ALERT_ID: ruleId,
      GDA_CHALLENGE: "example-challenge",
      GDA_SIGNING_SECRET: secret,
      DB: { prepare: (sql) => ({ bind: (...params) => ({ run: () => db.prepare(sql).run(...params) }) }) },
    },
  };
}

function delivery(body, { signed = body, timestamp = Math.floor(Date.now() / 1000), eventId = id } = {}) {
  const mac = createHmac("sha256", secret).update(`${timestamp}.`).update(signed).digest("hex");
  return new Request(`${origin}/price-drop`, { method: "POST", body, headers: {
    "X-GDA-Timestamp": String(timestamp), "X-GDA-Signature": `v1=${mac}`, "X-GDA-Event-Id": eventId,
  } });
}

test("serves the challenge for the configured rule", async (t) => {
  const { env } = fixture(t);
  const response = await receiver.fetch(new Request(`${origin}/.well-known/gda-price-alerts/${ruleId}`), env);
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("X-GDA-Webhook-Challenge"), env.GDA_CHALLENGE);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const unknown = await receiver.fetch(new Request(`${origin}/.well-known/gda-price-alerts/other`), env);
  assert.equal(unknown.status, 404);
});

test("commits the exact verified UTF-8 payload once across concurrent deliveries", async (t) => {
  const { db, env } = fixture(t);
  const statuses = await Promise.all([delivery(payload), delivery(payload)].map(async (request) => (
    await receiver.fetch(request, env)
  ).status));
  assert.deepEqual(statuses, [204, 204]);
  const rows = db.prepare("SELECT event_id, payload FROM price_drop_inbox").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event_id, id);
  assert.equal(rows[0].payload, payload.toString());
});

test("rejects invalid signatures, timestamps, bodies and headers before inserting a receipt", async (t) => {
  const { db, env } = fixture(t);
  const now = Math.floor(Date.now() / 1000);
  const invalid = [
    [delivery(Buffer.concat([payload, Buffer.from(" ")]), { signed: payload }), 401],
    [delivery(payload, { timestamp: now - 600 }), 401],
    [delivery(payload, { timestamp: now + 600 }), 401],
    [delivery(payload, { eventId: "wrong" }), 422],
    [delivery(Buffer.from("null")), 422],
    [delivery(Buffer.from("invalid json")), 400],
    [delivery(Buffer.from([0xff])), 400],
    [delivery(Buffer.alloc(16 * 1024 + 1)), 413],
  ];
  for (const [request, status] of invalid) assert.equal((await receiver.fetch(request, env)).status, status);
  assert.equal(db.prepare("SELECT count(*) AS total FROM price_drop_inbox").get().total, 0);
});
