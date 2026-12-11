import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  FAILURE_TEXT,
  FREE_INTERVAL_MS,
  PRICE_PATH,
  classify,
  freeDue,
  freshState,
  main,
  probe,
} from "./check-keyed-synthetic.mjs";

const ORIGIN = "https://game-data-api-staging.5150.workers.dev";
const STARTER = "gda_test_starterkeyvalue123";
const FREE = "gda_test_freekeyvalue456";
const ENV = { GDA_SMOKE_STARTER_KEY: STARTER, GDA_SMOKE_FREE_KEY: FREE };
const T0 = Date.parse("2026-12-16T10:00:00Z");
const MINUTE = 60_000;

const reply =
  (status, body = "") =>
  async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const apiError = (status, code) =>
  reply(status, { error: { code, message: "x", referenceId: "r" } });
const okPrices = JSON.stringify({
  store: "steam",
  productId: "1245620",
  prices: [{ region: "us" }],
});

function fakeApi({
  health = reply(200, "{}"),
  starter = reply(200, okPrices),
  free = reply(200, okPrices),
} = {}) {
  const calls = [];
  const fetchFn = async (url, init) => {
    const authorization = init.headers.Authorization;
    calls.push({ url: String(url), init });
    const handler =
      authorization === undefined ? health : authorization === `Bearer ${STARTER}` ? starter : free;
    return handler(url, init);
  };
  return { fetchFn, calls };
}

async function harness(t) {
  const dir = await mkdtemp(join(tmpdir(), "keyed-synthetic-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statePath = join(dir, "state.json");
  const sent = [];
  const logged = [];
  const run = (api, now, extra = {}) =>
    main([ORIGIN, statePath], ENV, {
      fetchFn: api.fetchFn,
      now,
      send: async (title, text) => {
        sent.push({ title, text });
      },
      log: (line) => logged.push(line),
      ...extra,
    });
  return { dir, statePath, sent, logged, run };
}

test("classification gives each answer a stable failure code", async () => {
  const cases = [
    [apiError(401, "invalid_api_key"), "invalid_api_key"],
    [apiError(401, "wrong_environment_key"), "wrong_environment_key"],
    [apiError(403, "entitlement_required"), "entitlement_required"],
    [apiError(429, "quota_exceeded"), "quota_exceeded"],
    [apiError(429, "rate_limited"), "rate_limited"],
    [reply(429, "<html>edge</html>"), "http_429"],
    [reply(401, "not json"), "http_401"],
    [reply(500, "oops"), "server_error"],
    [reply(503, { error: { code: "d1_unavailable" } }), "server_error"],
    [reply(404, { error: { code: "not_tracked" } }), "http_404"],
    [
      async () =>
        new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/" } }),
      "unexpected_redirect",
    ],
    [reply(200, "{not json"), "malformed_json"],
    [reply(200, ""), "empty_body"],
    [reply(200, "   \n"), "empty_body"],
    [reply(200, "{}"), "prices_missing"],
    [reply(200, { prices: null }), "prices_missing"],
    [
      async () => {
        throw new TypeError("fetch failed");
      },
      "network_error",
    ],
    [
      async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
      "timeout",
    ],
  ];
  for (const [handler, code] of cases) {
    const result = await probe("starter", ORIGIN, STARTER, { fetchFn: handler });
    assert.equal(result.ok, false, code);
    assert.equal(result.code, code);
    assert.ok(FAILURE_TEXT[code] || /^http_\d+$/.test(code), `${code} has page text`);
  }
  assert.equal(
    (await probe("starter", ORIGIN, STARTER, { fetchFn: reply(200, okPrices) })).ok,
    true,
  );
  assert.equal(
    (await probe("starter", ORIGIN, STARTER, { fetchFn: reply(200, { prices: [] }) })).ok,
    true,
  );
  assert.equal((await probe("health", ORIGIN, undefined, { fetchFn: reply(200, "") })).ok, true);
  assert.equal(classify("health", 503, "").code, "server_error");
  assert.equal(classify("health", 429, "").code, "http_429");
});

test("a request that never answers fails as a timeout", async () => {
  const hang = (_url, { signal }) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  const result = await probe("starter", ORIGIN, STARTER, { fetchFn: hang, timeoutMs: 20 });
  assert.deepEqual([result.ok, result.code], [false, "timeout"]);
});

test("a body that stalls after the headers fails as a timeout", async () => {
  const stall = (_url, { signal }) => {
    const body = new ReadableStream({
      start(controller) {
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
    });
    return Promise.resolve(new Response(body, { status: 200 }));
  };
  assert.equal(
    (await probe("starter", ORIGIN, STARTER, { fetchFn: stall, timeoutMs: 20 })).code,
    "timeout",
  );
});

test("one run makes three read-only requests with manual redirects, a timeout and the right keys", async (t) => {
  const h = await harness(t);
  const api = fakeApi();
  const report = await h.run(api, T0);
  assert.equal(api.calls.length, 3);
  assert.deepEqual(
    api.calls.map((c) => c.url),
    [`${ORIGIN}/v1/health`, `${ORIGIN}${PRICE_PATH}`, `${ORIGIN}${PRICE_PATH}`],
  );
  for (const { init } of api.calls) {
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "manual");
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.body, undefined);
  }
  assert.equal(api.calls[0].init.headers.Authorization, undefined);
  assert.equal(api.calls[1].init.headers.Authorization, `Bearer ${STARTER}`);
  assert.equal(api.calls[2].init.headers.Authorization, `Bearer ${FREE}`);
  assert.deepEqual(
    report.checks.map((c) => [c.check, c.state]),
    [
      ["health", "pass"],
      ["starter", "pass"],
      ["free", "pass"],
    ],
  );
  assert.equal(report.failed, false);
  assert.deepEqual(h.sent, []);
});

test("one failure never pages and fail, pass, fail never pages", async (t) => {
  const h = await harness(t);
  const bad = fakeApi({ starter: apiError(401, "invalid_api_key") });
  const good = fakeApi();
  await h.run(bad, T0);
  await h.run(good, T0 + 5 * MINUTE);
  await h.run(bad, T0 + 10 * MINUTE);
  await h.run(good, T0 + 15 * MINUTE);
  assert.deepEqual(h.sent, []);
});

test("two consecutive failures page once with the stable code, later failures stay quiet, one recovery line follows", async (t) => {
  const h = await harness(t);
  const bad = fakeApi({ starter: apiError(401, "invalid_api_key") });
  await h.run(bad, T0);
  assert.deepEqual(h.sent, []);
  const second = await h.run(bad, T0 + 5 * MINUTE);
  assert.equal(second.delivery, "ok");
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].title, /keyed reads failing at game-data-api-staging\.5150\.workers\.dev/);
  assert.match(h.sent[0].text, /starter: invalid_api_key \(HTTP 401\)/);
  assert.doesNotMatch(h.sent[0].text, /health:/);
  await h.run(bad, T0 + 10 * MINUTE);
  await h.run(bad, T0 + 15 * MINUTE);
  assert.equal(h.sent.length, 1);
  await h.run(fakeApi(), T0 + 20 * MINUTE);
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1].title, /recovered/);
  assert.equal(h.sent[1].text.split("\n").length, 1);
  assert.match(h.sent[1].text, /starter/);
  await h.run(fakeApi(), T0 + 25 * MINUTE);
  assert.equal(h.sent.length, 2);
  await h.run(bad, T0 + 30 * MINUTE);
  await h.run(bad, T0 + 35 * MINUTE);
  assert.equal(h.sent.length, 3);
});

test("a total outage pages health and the keyed read together, and a quota 429 is named as quota", async (t) => {
  const h = await harness(t);
  const down = fakeApi({
    health: reply(503, "down"),
    starter: reply(503, "down"),
    free: reply(503, "down"),
  });
  await h.run(down, T0);
  await h.run(down, T0 + 5 * MINUTE);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /health: server_error \(HTTP 503\)/);
  assert.match(h.sent[0].text, /starter: server_error \(HTTP 503\)/);

  const quota = await harness(t);
  const capped = fakeApi({ starter: apiError(429, "quota_exceeded") });
  await quota.run(capped, T0);
  await quota.run(capped, T0 + 5 * MINUTE);
  assert.match(quota.sent[0].text, /starter: quota_exceeded \(HTTP 429\).*not an outage/);
});

test("the free key repeats at most once per 15 minutes", async (t) => {
  const h = await harness(t);
  const api = fakeApi();
  const freeCalls = () =>
    api.calls.filter((c) => c.init.headers.Authorization === `Bearer ${FREE}`).length;
  const skipped = (report) => report.checks.find((c) => c.check === "free").state;
  assert.equal(skipped(await h.run(api, T0 + 2_000)), "pass");
  assert.equal(skipped(await h.run(api, T0 + 5 * MINUTE + 3_000)), "skipped");
  assert.equal(skipped(await h.run(api, T0 + 10 * MINUTE + 1_000)), "skipped");
  assert.equal(freeCalls(), 1);
  assert.equal(skipped(await h.run(api, T0 + 15 * MINUTE + 4_000)), "pass");
  assert.equal(freeCalls(), 2);
  assert.equal(api.calls.length, 3 + 2 + 2 + 3);
  assert.equal(freeDue({ ...freshState(), freeRanAt: T0 }, T0 + FREE_INTERVAL_MS - MINUTE), false);
  assert.equal(freeDue({ ...freshState(), freeRanAt: T0 + 60 * MINUTE }, T0), true);
});

test("the free key pages on its own after two of its runs fail", async (t) => {
  const h = await harness(t);
  const api = fakeApi({ free: apiError(403, "entitlement_required") });
  await h.run(api, T0);
  await h.run(api, T0 + 5 * MINUTE);
  assert.deepEqual(h.sent, []);
  await h.run(api, T0 + 15 * MINUTE);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /free: entitlement_required \(HTTP 403\)/);
});

test("state is written atomically with mode 0600, and a skipped free check keeps its failure count", async (t) => {
  const h = await harness(t);
  await h.run(fakeApi({ starter: reply(500, "x") }), T0);
  assert.equal((await stat(h.statePath)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(h.dir), ["state.json"]);
  const state = JSON.parse(await readFile(h.statePath, "utf8"));
  assert.equal(state.checks.starter.failures, 1);
  assert.equal(state.checks.starter.paged, false);
  assert.equal(state.freeRanAt, T0);
});

test("an unreadable or invalid state file is treated as fresh and rebuilt", async (t) => {
  for (const content of [
    "{not json",
    "[]",
    JSON.stringify({ version: 2 }),
    JSON.stringify({ version: 1, checks: { starter: { failures: -1 } } }),
    "",
  ]) {
    const h = await harness(t);
    await writeFile(h.statePath, content, { mode: 0o644 });
    const report = await h.run(fakeApi({ starter: reply(500, "x") }), T0);
    assert.equal(report.checks.find((c) => c.check === "starter").code, "server_error");
    assert.ok(
      h.logged.some((line) => /unreadable and will be rebuilt/.test(line)),
      content,
    );
    assert.deepEqual(h.sent, []);
    assert.equal(JSON.parse(await readFile(h.statePath, "utf8")).checks.starter.failures, 1);
    assert.equal((await stat(h.statePath)).mode & 0o777, 0o600);
  }
});

test("a failed alert delivery is retried on the next run instead of being lost", async (t) => {
  const h = await harness(t);
  const bad = fakeApi({ starter: apiError(401, "wrong_environment_key") });
  await h.run(bad, T0);
  const failed = await h.run(bad, T0 + 5 * MINUTE, {
    send: async () => {
      throw new Error("openmausbot down");
    },
  });
  assert.equal(failed.delivery, "failed");
  assert.equal(JSON.parse(await readFile(h.statePath, "utf8")).checks.starter.paged, false);
  await h.run(bad, T0 + 10 * MINUTE);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /wrong_environment_key/);
  assert.equal(JSON.parse(await readFile(h.statePath, "utf8")).checks.starter.paged, true);
});

test("a failed recovery delivery is retried while the key passes", async (t) => {
  const h = await harness(t);
  const bad = fakeApi({ starter: reply(500, "x") });
  await h.run(bad, T0);
  await h.run(bad, T0 + 5 * MINUTE);
  const failed = await h.run(fakeApi(), T0 + 10 * MINUTE, {
    send: async () => {
      throw new Error("down");
    },
  });
  assert.equal(failed.delivery, "failed");
  await h.run(fakeApi(), T0 + 15 * MINUTE);
  assert.deepEqual(
    h.sent.map((m) => /recovered/.test(m.title)),
    [false, true],
  );
  await h.run(fakeApi(), T0 + 20 * MINUTE);
  assert.equal(h.sent.length, 2);
});

test("--dry-run prints per-check results, sends nothing and writes nothing", async (t) => {
  const h = await harness(t);
  const bad = fakeApi({ starter: apiError(401, "invalid_api_key"), health: reply(200, "{}") });
  const report = await main([ORIGIN, h.statePath, "--dry-run"], ENV, {
    fetchFn: bad.fetchFn,
    now: T0,
    send: async () => {
      throw new Error("must not send");
    },
    log: (line) => h.logged.push(line),
  });
  assert.equal(report.dryRun, true);
  assert.deepEqual(
    report.checks.map((c) => [c.check, c.state, c.code]),
    [
      ["health", "pass", null],
      ["starter", "fail", "invalid_api_key"],
      ["free", "pass", null],
    ],
  );
  assert.deepEqual(await readdir(h.dir), []);
  await writeFile(h.statePath, "keep me");
  await main([ORIGIN, h.statePath, "--dry-run"], ENV, {
    fetchFn: bad.fetchFn,
    now: T0,
    send: async () => {},
    log: () => {},
  });
  assert.equal(await readFile(h.statePath, "utf8"), "keep me");
  assert.deepEqual(await readdir(h.dir), ["state.json"]);
});

test("keys never reach an alert, a log line or an error", async (t) => {
  const h = await harness(t);
  const bad = fakeApi({
    starter: apiError(401, "invalid_api_key"),
    free: apiError(401, "invalid_api_key"),
  });
  await h.run(bad, T0);
  await h.run(bad, T0 + 5 * MINUTE);
  const everything = JSON.stringify([h.sent, h.logged, await readFile(h.statePath, "utf8")]);
  assert.ok(
    !everything.includes(STARTER) &&
      !everything.includes(FREE) &&
      !everything.includes("gda_test_"),
  );
  for (const argv of [
    [ORIGIN, h.statePath],
    ["http://example.com", h.statePath],
  ]) {
    const error = await main(argv, { ...ENV, GDA_SMOKE_FREE_KEY: undefined }, {}).catch((e) => e);
    assert.ok(!String(error.message).includes(STARTER));
  }
});

test("bad usage is refused before any request", async (t) => {
  const h = await harness(t);
  const never = async () => {
    throw new Error("no request expected");
  };
  const cases = [
    [[], ENV, /Usage/],
    [[ORIGIN], ENV, /Usage/],
    [[ORIGIN, h.statePath, "--run"], ENV, /Usage/],
    [[ORIGIN, h.statePath, "--dry-run", "extra"], ENV, /Usage/],
    [["http://api.example.com", h.statePath], ENV, /https origin/],
    [["https://user:pass@api.example.com", h.statePath], ENV, /https origin/],
    [["not a url", h.statePath], ENV, /https origin/],
    [[ORIGIN, h.statePath], { GDA_SMOKE_FREE_KEY: FREE }, /GDA_SMOKE_STARTER_KEY/],
    [[ORIGIN, h.statePath], { ...ENV, GDA_SMOKE_FREE_KEY: "has space" }, /GDA_SMOKE_FREE_KEY/],
    [
      [ORIGIN, h.statePath],
      { ...ENV, GDA_SMOKE_STARTER_KEY: "line\nbreak" },
      /GDA_SMOKE_STARTER_KEY/,
    ],
  ];
  for (const [argv, env, message] of cases) {
    await assert.rejects(main(argv, env, { fetchFn: never }), message);
  }
});

test("a lost recovery line does not hide the next outage", async (t) => {
  const h = await harness(t);
  const bad = fakeApi({ starter: reply(500, "x") });
  await h.run(bad, T0);
  await h.run(bad, T0 + 5 * MINUTE);
  assert.equal(h.sent.length, 1);
  await h.run(fakeApi(), T0 + 10 * MINUTE, {
    send: async () => {
      throw new Error("down");
    },
  });
  assert.ok(h.logged.includes("keyed-synthetic alert delivery failed"));
  await h.run(bad, T0 + 15 * MINUTE);
  assert.equal(h.sent.length, 1);
  await h.run(bad, T0 + 20 * MINUTE);
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1].title, /failing/);
  await h.run(bad, T0 + 25 * MINUTE);
  assert.equal(h.sent.length, 2);
});
