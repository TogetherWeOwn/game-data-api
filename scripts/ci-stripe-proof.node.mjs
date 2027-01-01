import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// ci-stripe-proof.sh against a fake Worker and a fake Stripe, on a fake clock. Each proof session's
// checkout.session.expired is either delivered to this deploy's Worker some seconds after the session
// expires, or "lost": delivered to a Worker of another deploy, which answers 200 without recording it.
const script = fileURLToPath(new URL("./ci-stripe-proof.sh", import.meta.url));
const BASE = "https://gda.example.test";
const COMMIT = "c".repeat(40);
const START = 1_800_000_000;

const fakeCurl = `#!/usr/bin/env node
const fs = require("node:fs");
const file = process.env.FAKE_WORLD;
const w = JSON.parse(fs.readFileSync(file, "utf8"));
const args = process.argv.slice(2);
const url = new URL(args.find((a) => /^https?:/.test(a)));
const data = new URLSearchParams();
args.forEach((a, i) => args[i - 1] === "--data-urlencode" && data.append(...a.split(/=(.*)/s)));
const method = args.includes("-X") ? args[args.indexOf("-X") + 1] : args.includes("-G") || !data.size ? "GET" : "POST";
// health answers carry their status after a newline when asked with -w, as curl's -w '\\n%{http_code}'
// slow answers: slowHealth [from second, seconds], slowStripe seconds per call, slowFirstCreate seconds;
// an answer slower than --max-time is a timeout at --max-time, as curl's exit 28
const health = url.origin === "${BASE}";
const sent = w.clock - ${START};
const delay = health
  ? (w.slowHealth && sent >= w.slowHealth[0] ? w.slowHealth[1] : 0)
  : (w.slowStripe ?? 0) + (method === "POST" && url.pathname === "/v1/checkout/sessions" && !w.sessions.length ? (w.slowFirstCreate ?? 0) : 0);
const maxTime = Number(args[args.indexOf("--max-time") + 1]);
if (!(maxTime > 0)) process.exit(2);
if (delay > maxTime) {
  w.clock += maxTime;
  w.log.push({ t: w.clock - ${START}, sent, method, path: url.pathname, status: 28 });
  fs.writeFileSync(file, JSON.stringify(w));
  process.exit(28);
}
w.clock += delay;
const t = w.clock - ${START};
const at = (n) => (w.fail?.[n] && w.fail[n].attempt === w.sessions.length ? w.fail[n] : null);
const save = () => fs.writeFileSync(file, JSON.stringify(w));
const reply = (status, body) => {
  w.log.push({ t, sent, method, path: url.pathname, status });
  save();
  process.stdout.write(typeof body === "string" ? body : JSON.stringify(body));
  if (args.includes("-w")) process.stdout.write("\\n" + status);
  process.exit(status >= 400 && args.includes("--fail-with-body") ? 22 : 0);
};
const shown = (s) => ({ id: s.id, status: s.status, currency: w.fail?.currency ?? "usd",
  adaptive_pricing: { enabled: false }, custom_text: { submit: { message: s.message } },
  line_items: { data: [{ description: "Game Data API", price: { currency: "usd" } }] } });
const delivered = (s, i) => s.expiredAt !== null && s.deploy === w.worker.deploy &&
  [w.deliveries[i] ?? "lost"].flat().some((d) => d !== "lost" && s.expiredAt + d <= t);
if (health) {
  if (url.pathname !== "/v1/health") reply(404, {});
  if (w.unreachable && t >= w.unreachable[0] && t < w.unreachable[1]) {
    w.log.push({ t, sent, method, path: url.pathname, status: 0 });
    save();
    process.exit(7);
  }
  // errors: [from, to, status, body]; a code string becomes the Worker's error body, as src/http.ts writes it
  const error = (w.errors ?? []).find(([from, to]) => t >= from && t < to);
  if (error) {
    const [, , status, body] = error;
    reply(status, typeof body === "string" && !body.startsWith("<")
      ? { error: { code: body, message: "synthetic", referenceId: "req_test" } } : body);
  }
  // stale: [from, to, answer] windows in which health answers for another commit or deploy
  const stale = (w.stale ?? []).find(([from, to]) => t >= from && t < to);
  const drifted = w.driftAt !== undefined && t >= w.driftAt;
  const live = stale || drifted ? { commit: "d".repeat(40), deploy: "other.1", ...stale?.[2] } : w.worker;
  const webhook = live.webhook ?? (w.verified || w.sessions.some(delivered) ? "verified" : "unverified");
  reply(200, { commit: live.commit, billing: w.billingOffAt <= t ? { mode: "off", deploy: w.legacyOff ? undefined : live.deploy } : { mode: "live", deploy: live.deploy, webhook } });
}
const path = url.pathname.replace(/^\\/v1/, "");
if (path === "/webhook_endpoints")
  reply(200, { has_more: false, data: [{ id: "we_test", url: "${BASE}/v1/billing/webhook", status: "enabled", enabled_events: ["*"] }] });
if (path === "/checkout/sessions" && method === "POST") {
  if (at("create")) reply(at("create").status, { error: { message: "synthetic failure" } });
  const s = { id: "cs_test_" + (w.sessions.length + 1), status: "open", created: t, expiredAt: null,
    deploy: data.get("metadata[deploy]"), purpose: data.get("metadata[purpose]"), message: data.get("custom_text[submit][message]") };
  w.sessions.push(s);
  reply(200, shown(s));
}
const s = w.sessions.find((x) => path.startsWith("/checkout/sessions/" + x.id));
if (s && path.endsWith("/expire")) {
  if (at("expire")) reply(at("expire").status, { error: { message: "synthetic failure" } });
  Object.assign(s, { status: "expired", expiredAt: t });
  reply(200, shown(s));
}
if (s) reply(200, shown(s));
reply(404, { error: { message: "no such route" } });
`;

function prove(world, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "stripe-proof-"));
  try {
    const file = join(dir, "world.json");
    const full = {
      clock: START,
      worker: { commit: COMMIT, deploy: "900.1" },
      deliveries: [],
      sessions: [],
      log: [],
      ...world,
    };
    writeFileSync(file, JSON.stringify(full));
    const bin = (name, body) => {
      writeFileSync(join(dir, name), body);
      chmodSync(join(dir, name), 0o755);
    };
    bin("curl", fakeCurl);
    const clock = `#!/usr/bin/env bash
world="$(<"$FAKE_WORLD")"
[[ "$world" =~ \\"clock\\":([0-9]+)[,}] ]] || { echo "fake clock is not an integer" >&2; exit 2; }
now="\${BASH_REMATCH[1]}"
`;
    bin(
      "sleep",
      `${clock}[[ "$1" =~ ^[0-9]+$ ]] || exit 2
printf %s "\${world/\\"clock\\":$now/\\"clock\\":$((now + $1))}" > "$FAKE_WORLD"
`,
    );
    bin("date", `${clock}[[ "$1" == +%s ]] || exit 2\necho "$now"\n`);
    const result = spawnSync("bash", [script, BASE], {
      encoding: "utf8",
      timeout: 60_000,
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        FAKE_WORLD: file,
        GITHUB_SHA: COMMIT,
        GITHUB_RUN_ID: "900",
        GITHUB_RUN_ATTEMPT: "1",
        STRIPE_SECRET_KEY: "sk_test_synthetic",
        STRIPE_PRICE_STARTER: "price_synthetic",
        ...env,
      },
    });
    const end = JSON.parse(readFileSync(file, "utf8"));
    const creates = end.log.filter(
      (r) => r.method === "POST" && r.path === "/v1/checkout/sessions",
    );
    return {
      code: result.status,
      out: result.stdout + result.stderr,
      // when each proof session opened, in seconds from the start
      opened: end.sessions.map((s) => s.created),
      sessions: end.sessions,
      creates: creates.length,
      requests: end.log.length,
      seconds: end.clock - START,
      // seconds from sending the first create, where the five minutes start, to each create and to the end
      starts: creates.map((r) => r.sent - creates[0].sent),
      window: creates.length ? end.clock - START - creates[0].sent : null,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a lost first event no longer fails the deploy: a fresh session after 30 s proves it", () => {
  const r = prove({ deliveries: ["lost", 4] });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.opened, [0, 30]);
  assert.match(r.out, /Stripe webhook verified after 2 proof Checkout sessions/);
  assert.ok(r.sessions.every((s) => s.deploy === "900.1" && s.purpose === "deploy_webhook_proof"));
});

test("an already verified deployment opens no session", () => {
  const r = prove({ verified: true });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.creates, 0);
  assert.match(r.out, /already verified/);
});

test("billing-off proof waits for the intended attempt of the same commit", () => {
  const r = prove(
    {
      billingOffAt: 0,
      stale: [[0, 5, { commit: COMMIT, deploy: "900.0" }]],
    },
    { STRIPE_SECRET_KEY: "" },
  );
  assert.equal(r.code, 0, r.out);
  assert.equal(r.seconds, 5);
  assert.equal(r.requests, 2);
  assert.equal(r.creates, 0);
});

test("billing-off proof requires an attempt for deploys and accepts legacy rollback health", () => {
  const legacy = { billingOffAt: 0, legacyOff: true };
  const env = { STRIPE_SECRET_KEY: "" };
  const deploy = prove(legacy, env);
  assert.equal(deploy.code, 1, deploy.out);
  assert.equal(deploy.requests, 12);
  assert.match(deploy.out, /reports billing "stale"/);
  const rollback = prove(legacy, { ...env, PROOF_DEPLOY_ID: "800.2" });
  assert.equal(rollback.code, 0, rollback.out);
  assert.equal(rollback.requests, 1);
  const wrongAttempt = prove({ billingOffAt: 0 }, { ...env, PROOF_DEPLOY_ID: "800.2" });
  assert.equal(wrongAttempt.code, 1, wrongAttempt.out);
  assert.equal(wrongAttempt.requests, 12);
});

test("an event that arrives at once ends the proof after one session", () => {
  const r = prove({ deliveries: [3] });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.opened, [0]);
});

test("a late or repeated event for any session of this deploy verifies it without more sessions", () => {
  const late = prove({ deliveries: [70] });
  assert.equal(late.code, 0, late.out);
  assert.deepEqual(late.opened, [0, 30]);
  const twice = prove({ deliveries: [[8, 9]] });
  assert.equal(twice.code, 0, twice.out);
  assert.deepEqual(twice.opened, [0]);
});

test("with no delivery it opens at most four sessions and fails at five minutes without naming a cause", () => {
  const r = prove({});
  assert.equal(r.code, 1);
  assert.deepEqual(r.opened, [0, 30, 90, 210]);
  assert.ok(r.window >= 299 && r.window <= 300, String(r.window));
  assert.match(
    r.out,
    /No Stripe event verified deploy 900\.1 within 5 minutes after 4 proof Checkout sessions/,
  );
  assert.doesNotMatch(r.out, /probably/);
});

test("it proves only the intended deployment and stops when another one serves", () => {
  const wrong = prove({ worker: { commit: COMMIT, deploy: "899.1" } });
  assert.equal(wrong.code, 1);
  assert.equal(wrong.creates, 0);
  assert.match(wrong.out, /reports billing 'stale'/);
  // drift that lasts stops 30 s after its first answer, though the event is due and a retry falls due
  for (const deliveries of [["lost"], [22]]) {
    const drift = prove({ driftAt: 20, deliveries });
    assert.equal(drift.code, 1);
    assert.equal(drift.seconds, 50);
    assert.deepEqual(drift.opened, [0]);
    assert.match(drift.out, /no longer serves commit c{40} with deploy 900\.1/);
  }
  const off = prove({ billingOffAt: 20 });
  assert.equal(off.code, 1);
  assert.deepEqual(off.opened, [0]);
  assert.match(off.out, /reports billing 'off'/);
});

test("an unreachable health check opens no session until it answers, nor one in the last minute", () => {
  const r = prove({ unreachable: [25, 100], deliveries: ["lost", 4] });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.opened, [0, 100]);
  const late = prove({ unreachable: [25, 250] });
  assert.equal(late.code, 1);
  assert.deepEqual(late.opened, [0]);
});

test("a session Stripe did not confirm stops the proof without another attempt", () => {
  const create = prove({ fail: { create: { attempt: 0, status: 500 } } });
  assert.equal(create.code, 1);
  assert.equal(create.creates, 1);
  assert.match(create.out, /Stripe did not confirm a proof Checkout session \(attempt 1\)/);
  const secondCreate = prove({ fail: { create: { attempt: 1, status: 500 } } });
  assert.equal(secondCreate.code, 1);
  assert.equal(secondCreate.creates, 2);
  const expire = prove({ fail: { expire: { attempt: 1, status: 500 } } });
  assert.equal(expire.code, 1);
  assert.equal(expire.creates, 1);
  assert.match(expire.out, /did not confirm Checkout session cs_test_1 expired/);
  const notExpired = prove({ fail: { expire: { attempt: 1, status: 200 } } });
  assert.equal(notExpired.code, 1);
  assert.equal(notExpired.creates, 1);
  assert.match(notExpired.out, /did not confirm Checkout session cs_test_1 expired/);
  const currency = prove({ fail: { currency: "eur" } });
  assert.equal(currency.code, 1);
  assert.equal(currency.creates, 1);
  assert.match(currency.out, /does not show the Starter plan text/);
});

test("rollback proves the target's own deploy ID the same way", () => {
  const target = "a".repeat(40);
  const r = prove(
    { worker: { commit: target, deploy: "800.2" }, deliveries: ["lost", 4] },
    { GITHUB_SHA: target, PROOF_DEPLOY_ID: "800.2", GITHUB_RUN_ID: "901" },
  );
  assert.equal(r.code, 0, r.out);
  assert.ok(r.sessions.every((s) => s.deploy === "800.2"));
  const verified = prove(
    { worker: { commit: target, deploy: target }, verified: true },
    { GITHUB_SHA: target, PROOF_DEPLOY_ID: target },
  );
  assert.equal(verified.code, 0, verified.out);
  assert.equal(verified.creates, 0);
});

test("a proof counts only if health reports it within the five minutes, however slow the calls", () => {
  // the first session takes 3 s to create, so its event lands 299, 300 or 301 s after the start
  const inside = prove({ slowFirstCreate: 3, deliveries: [296] });
  assert.equal(inside.code, 0, inside.out);
  assert.equal(inside.seconds, 299);
  for (const after of [297, 298]) {
    const late = prove({ slowFirstCreate: 3, deliveries: [after] });
    assert.equal(late.code, 1, late.out);
    assert.ok(late.window <= 300, String(late.window));
    assert.doesNotMatch(late.out, /verified after/);
  }
  // each health answer takes 4 s, so a request that cannot answer before the deadline times out at it
  const slowInside = prove({ slowHealth: [0, 4], deliveries: [280] });
  assert.equal(slowInside.code, 0, slowInside.out);
  const slowLate = prove({ slowHealth: [0, 4], deliveries: [298] });
  assert.equal(slowLate.code, 1, slowLate.out);
  assert.ok(slowLate.window <= 300, String(slowLate.window));
  // an answer that arrives at the deadline itself is late too
  const atDeadline = prove({ slowHealth: [0, 2], deliveries: [298] });
  assert.equal(atDeadline.code, 1, atDeadline.out);
  assert.match(
    atDeadline.out,
    /last \/v1\/health answer before the deadline reported billing 'unverified'/,
  );
});

test("slow Stripe calls still expire every session and open none in the last minute", () => {
  const r = prove({ slowStripe: 15 });
  assert.equal(r.code, 1, r.out);
  assert.ok(r.sessions.length > 1);
  assert.ok(r.sessions.every((s) => s.status === "expired"));
  assert.ok(
    r.starts.every((t) => t <= 240),
    String(r.starts),
  );
  assert.ok(r.window <= 300, String(r.window));
});

test("a health error neither stops nor credits the proof, and only a fresh unverified answer retries", () => {
  // the Worker's busy answer, as src/routes.ts sends it for a D1 busy error
  const busy = [8, 12, 503, "temporarily_unavailable"];
  const delayed = prove({ errors: [busy], deliveries: [19] });
  assert.equal(delayed.code, 0, delayed.out);
  assert.deepEqual(delayed.opened, [0]);
  const lost = prove({ errors: [busy], deliveries: ["lost", 4] });
  assert.equal(lost.code, 0, lost.out);
  assert.deepEqual(lost.opened, [0, 30]);
  // errors from the retry time on hold the next session until health answers unverified again
  const held = prove({ errors: [[28, 47, 503, "database_unavailable"]], deliveries: ["lost", 4] });
  assert.equal(held.code, 0, held.out);
  assert.equal(held.opened.length, 2);
  assert.ok(held.opened[1] >= 47, String(held.opened));
  // before the first session too
  const early = prove({ errors: [[0, 20, 503, "schema_unavailable"]], deliveries: [3] });
  assert.equal(early.code, 0, early.out);
  assert.deepEqual(early.opened, [20]);
  // drift after an error, or around one, still stops 30 s after its first answer
  for (const errors of [[busy], [[20, 40, 503, "temporarily_unavailable"]]]) {
    const drift = prove({ errors, driftAt: 15 });
    assert.equal(drift.code, 1);
    assert.equal(drift.seconds, 45);
    assert.deepEqual(drift.opened, [0]);
    assert.match(drift.out, /no longer serves commit c{40} with deploy 900\.1/);
  }
});

test("a stale health answer after Checkout opens is rechecked, and one session still proves the deploy", () => {
  // unverified at 5 s, stale at 10 s, verified at 15 s
  const once = prove({ stale: [[10, 11]], deliveries: [12] });
  assert.equal(once.code, 0, once.out);
  assert.equal(once.seconds, 15);
  assert.deepEqual(once.opened, [0]);
  assert.match(once.out, /Stripe webhook verified after 1 proof Checkout session:/);
  // the first answer after Checkout, as in production run 51334047961
  const first = prove({ stale: [[5, 6]], deliveries: [3] });
  assert.equal(first.code, 0, first.out);
  assert.equal(first.seconds, 10);
  assert.deepEqual(first.opened, [0]);
  // a matching answer ends the recheck, so a later stale answer gets its own
  const twice = prove({
    stale: [
      [5, 25],
      [30, 50],
    ],
    deliveries: ["lost", 4],
  });
  assert.equal(twice.code, 0, twice.out);
  assert.deepEqual(twice.opened, [0, 50]);
});

test("when the previous version takes the event and a health read, the scheduled retry proves the deploy", () => {
  // as in production run 51334047961: stale at 5 s, then this deploy's own answer is unverified
  const r = prove({ stale: [[5, 6]], deliveries: ["lost", 4] });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.opened, [0, 30]);
  assert.equal(r.seconds, 35);
  assert.match(r.out, /Stripe webhook verified after 2 proof Checkout sessions/);
  // stale again when the retry is due: the next matching unverified answer opens it
  const due = prove({
    stale: [
      [5, 6],
      [30, 31],
    ],
    deliveries: ["lost", 4],
  });
  assert.equal(due.code, 0, due.out);
  assert.deepEqual(due.opened, [0, 35]);
  // with every event lost, the retries keep their times and their limit
  const lost = prove({ stale: [[5, 6]] });
  assert.equal(lost.code, 1, lost.out);
  assert.deepEqual(lost.opened, [0, 30, 90, 210]);
  assert.ok(lost.window <= 300, String(lost.window));
});

test("a stale answer never credits another commit or deploy, nor opens a session", () => {
  for (const other of [
    { commit: "d".repeat(40), deploy: "900.1" },
    { commit: COMMIT, deploy: "899.1" },
  ]) {
    const credited = prove({ stale: [[5, 1000, { ...other, webhook: "verified" }]] });
    assert.equal(credited.code, 1, credited.out);
    assert.equal(credited.seconds, 35);
    assert.doesNotMatch(credited.out, /verified after/);
    // the retry is due at 30 s, but waits for this deploy's own unverified answer
    const held = prove({
      stale: [[25, 45, { ...other, webhook: "unverified" }]],
      deliveries: ["lost", 4],
    });
    assert.equal(held.code, 0, held.out);
    assert.deepEqual(held.opened, [0, 45]);
  }
});

test("stale answers cannot extend the five minutes or the four sessions", () => {
  const late = prove({ driftAt: 285 });
  assert.equal(late.code, 1, late.out);
  assert.ok(late.window <= 300, String(late.window));
  assert.equal(late.creates, 4);
  assert.match(late.out, /last \/v1\/health answer before the deadline reported billing 'stale'/);
  // answers that alternate between this deploy and another
  const flapping = prove({
    stale: Array.from({ length: 40 }, (_, i) => [i * 10 + 5, i * 10 + 10]),
  });
  assert.equal(flapping.code, 1, flapping.out);
  assert.ok(flapping.window <= 300, String(flapping.window));
  assert.equal(flapping.creates, 4);
});

test("persistent health errors fail inside the deadline, naming the answer, without crediting it", () => {
  const verifiedBody = {
    commit: COMMIT,
    billing: { mode: "live", deploy: "900.1", webhook: "verified" },
  };
  for (const [status, body, named] of [
    [503, "temporarily_unavailable", "HTTP 503 temporarily_unavailable"],
    [500, "internal_error", "HTTP 500 internal_error"],
    [502, "<html>Bad gateway</html>", "HTTP 502"],
    [200, { commit: COMMIT }, "HTTP 200 without billing"],
    [503, verifiedBody, "HTTP 503"],
  ]) {
    // the event arrives, but no health answer reports it
    const r = prove({ errors: [[5, 1000, status, body]], deliveries: [3] });
    assert.equal(r.code, 1, r.out);
    assert.deepEqual(r.opened, [0]);
    assert.ok(r.window <= 300, String(r.window));
    assert.ok(
      r.out.includes(
        `the last /v1/health answer before the deadline reported billing 'unknown (${named})'`,
      ),
      r.out,
    );
  }
  const before = prove({ errors: [[0, 1000, 503, "temporarily_unavailable"]] });
  assert.equal(before.code, 1);
  assert.equal(before.creates, 0);
  assert.ok(before.seconds <= 65, String(before.seconds));
  assert.match(before.out, /reports billing 'unknown \(HTTP 503 temporarily_unavailable\)'/);
});
