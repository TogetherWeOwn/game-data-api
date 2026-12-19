import assert from "node:assert/strict";
import { test } from "node:test";
import { EXIT, run } from "./check-sale-opening.mjs";

const OPEN = Date.parse("2026-12-17T18:07:00Z");
const BEFORE = Date.parse("2026-12-17T17:30:00Z");
const sale_window = {
  starts_at: "2026-12-17T18:00:00.000Z",
  ends_at: "2027-01-04T18:00:00.000Z",
  during_hours: 1,
  after_hours: 6,
};
const health = (canary = {}) => ({
  commit: "abc",
  prices: {
    steam: {
      canary: {
        status: "passing",
        last_run_at: "2026-12-17T18:07:30.000Z",
        gate_opened_at: "2026-12-04T02:08:03.816Z",
        streak_runs: 20,
        cadence_hours: 1,
        sale_window,
        ...canary,
      },
    },
  },
});
const answer = (status, body) => async () => ({ status, json: async () => body });
const argv = (...parts) => parts;

test("health passes at opening with the hourly cadence and a run since 18:07", async () => {
  const report = await run(
    argv(
      "health",
      "production",
      "--now",
      "2026-12-17T18:07:00Z",
      "--since",
      "2026-12-17T18:07:00Z",
    ),
    {},
    {
      request: async (url, init) => {
        assert.equal(url, "https://game-data-api-production.5150.workers.dev/v1/health");
        assert.equal(init.redirect, "error");
        return answer(200, health())();
      },
    },
  );
  assert.equal(report.state, "pass");
  assert.equal(EXIT[report.state], 0);
  assert.equal(report.canary.cadence_hours, 1);
});

test("health is pending until the canary has run since the given time, and fails on a wrong cadence", async () => {
  const stale = await run(
    argv(
      "health",
      "production",
      "--now",
      "2026-12-17T18:07:00Z",
      "--since",
      "2026-12-17T18:07:00Z",
    ),
    {},
    {
      request: answer(200, health({ last_run_at: "2026-12-17T17:08:00.000Z" })),
    },
  );
  assert.deepEqual([stale.state, stale.pending], ["pending", ["canary_not_run_since"]]);
  assert.equal(EXIT.pending, 3);
  const slow = await run(
    argv("health", "production", "--now", String(new Date(OPEN).toISOString())),
    {},
    {
      request: answer(200, health({ cadence_hours: 6 })),
    },
  );
  assert.deepEqual([slow.state, slow.failures], ["fail", ["cadence_6_expected_1"]]);
  const early = await run(
    argv("health", "production", "--now", new Date(BEFORE).toISOString()),
    {},
    {
      request: answer(200, health({ cadence_hours: 6 })),
    },
  );
  assert.equal(early.state, "pass");
});

test("health fails on a closed gate, a failing canary, a moved window and an unreachable Worker", async () => {
  const now = new Date(BEFORE).toISOString();
  const cases = [
    [health({ gate_opened_at: null, cadence_hours: 6 }), "canary_gate_closed"],
    [health({ status: "failing", cadence_hours: 6 }), "canary_failing"],
    [
      health({
        cadence_hours: 6,
        sale_window: { ...sale_window, starts_at: "2026-12-18T18:00:00.000Z" },
      }),
      "sale_window_mismatch",
    ],
    [
      health({ cadence_hours: 6, sale_window: { ...sale_window, during_hours: 2 } }),
      "sale_window_hours_mismatch",
    ],
    [{ commit: "abc", prices: { steam: {} } }, "steam_canary_missing"],
  ];
  for (const [body, failure] of cases) {
    const report = await run(
      argv("health", "staging", "--now", now),
      {},
      { request: answer(200, body) },
    );
    assert.equal(report.state, "fail");
    assert.ok(report.failures.includes(failure), `${failure} in ${report.failures}`);
  }
  const down = await run(
    argv("health", "staging"),
    {},
    {
      request: async () => {
        throw new Error("offline");
      },
    },
  );
  assert.deepEqual(down.failures, ["health_http_0"]);
});

const event = (state) => ({
  id: "steam-winter-2026",
  startsAt: "2026-12-17T18:00:00.000Z",
  endsAt: "2027-01-04T18:00:00.000Z",
  state,
});
test("calendar checks both regions against the expected event state for the time", async () => {
  const env = { GDA_SMOKE_STARTER_KEY: "gda_live_fixture" };
  const urls = [];
  const request = (state) => async (url, init) => {
    urls.push(url);
    assert.equal(init.headers.Authorization, "Bearer gda_live_fixture");
    return answer(200, { data: [event(state)] })();
  };
  const active = await run(argv("calendar", "production", "--now", "2026-12-17T18:07:00Z"), env, {
    request: request("active"),
  });
  assert.equal(active.state, "pass");
  assert.deepEqual(
    urls.map((url) => new URL(url).searchParams.get("region")),
    ["us", "gb"],
  );
  const lagging = await run(argv("calendar", "production", "--now", "2026-12-17T18:07:00Z"), env, {
    request: request("upcoming"),
  });
  assert.deepEqual(lagging.failures, [
    "us_state_upcoming_expected_active",
    "gb_state_upcoming_expected_active",
  ]);
  const upcoming = await run(argv("calendar", "production", "--now", "2026-12-17T17:30:00Z"), env, {
    request: request("upcoming"),
  });
  assert.equal(upcoming.state, "pass");
});

test("calendar reports the closed switch, a missing event and a denied key", async () => {
  const env = { GDA_SMOKE_STARTER_KEY: "gda_live_fixture" };
  const off = await run(argv("calendar", "production"), env, {
    request: answer(503, { error: { code: "sale_calendar_unavailable" } }),
  });
  assert.deepEqual(off.failures, [
    "us_http_503_sale_calendar_unavailable",
    "gb_http_503_sale_calendar_unavailable",
  ]);
  const missing = await run(argv("calendar", "production"), env, {
    request: answer(200, { data: [] }),
  });
  assert.deepEqual(missing.failures, ["us_event_missing", "gb_event_missing"]);
  const denied = await run(argv("calendar", "staging"), env, {
    request: answer(403, { error: { code: "entitlement_required" } }),
  });
  assert.equal(denied.failures[0], "us_http_403_entitlement_required");
});

test("signups pass while armed or reported and fail when tracking is unavailable", async () => {
  const url = "https://game-data-api-production.5150.workers.dev";
  const env = { GDA_ADMIN_TOKEN: "token", GDA_URL: url };
  const funnel = (status, signupAttempts = null) => ({
    saleSignupCohort: {
      openingHours: {
        from: "2026-12-17T18:00:00Z",
        to: "2026-12-18T00:00:00.000Z",
        status,
        signupAttempts,
      },
    },
  });
  const request = (body) => async (target, init) => {
    assert.equal(target, `${url}/v1/admin/funnel`);
    assert.equal(init.headers.Authorization, "Bearer token");
    return answer(200, body)();
  };
  assert.equal(
    (await run(argv("signups", "production"), env, { request: request(funnel("pending")) })).state,
    "pass",
  );
  const reported = await run(argv("signups", "production"), env, {
    request: request(funnel("reported", 12)),
  });
  assert.deepEqual([reported.state, reported.signupAttempts], ["pass", 12]);
  const none = await run(argv("signups", "production"), env, {
    request: request(funnel("reported", 0)),
  });
  assert.deepEqual([none.state, none.signupAttempts], ["pass", 0]);
  for (const invalid of [null, undefined, -1, 1.5, "12", Infinity]) {
    const uncounted = await run(argv("signups", "production"), env, {
      request: request(funnel("reported", invalid)),
    });
    assert.deepEqual(
      [uncounted.state, uncounted.failures, uncounted.signupAttempts],
      ["fail", ["signup_count_invalid"], null],
    );
  }
  const unavailable = await run(argv("signups", "production"), env, {
    request: request(funnel("unavailable")),
  });
  assert.deepEqual(unavailable.failures, ["signup_tracking_unavailable"]);
  await assert.rejects(
    run(argv("signups", "staging"), env, { request: request(funnel("pending")) }),
    /GDA_URL/,
  );
});

test("rejects unknown checks, environments and options before any request", async () => {
  const request = async () => assert.fail("no request expected");
  for (const args of [
    ["nope", "production"],
    ["health", "local"],
    ["health", "production", "--since"],
    ["calendar", "production", "--since", "2026-12-17T18:00:00Z"],
  ]) {
    await assert.rejects(run(args, {}, { request }), /Usage|Invalid/);
  }
});
