const HOSTS = {
  production: "https://game-data-api-production.5150.workers.dev",
  staging: "https://game-data-api-staging.5150.workers.dev",
};
const SALE = {
  id: "steam-winter-2026",
  startsAt: "2026-12-17T18:00:00.000Z",
  endsAt: "2027-01-04T18:00:00.000Z",
};
const SALE_HOURS = { during: 1, after: 6 };
const SIGNUP_OPENING = { from: "2026-12-17T18:00:00Z", to: "2026-12-18T00:00:00.000Z" };
const REGIONS = ["us", "gb"];
const TIMEOUT_MS = 10_000;

export const EXIT = { pass: 0, fail: 1, usage: 2, pending: 3 };

class Usage extends Error {}

const stateOf = (failures, pending) =>
  failures.length ? "fail" : pending.length ? "pending" : "pass";

async function getJson(request, url, headers = {}) {
  try {
    const response = await request(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await response.json().catch(() => null);
    return { status: response.status, body };
  } catch {
    return { status: 0, body: null };
  }
}

export async function checkHealth(environment, { now, since }, request = fetch) {
  const { status, body } = await getJson(request, `${HOSTS[environment]}/v1/health`);
  const failures = [];
  const pending = [];
  if (status !== 200) failures.push(`health_http_${status}`);
  const canary = body?.prices?.steam?.canary;
  if (status === 200 && !canary) failures.push("steam_canary_missing");
  if (canary) {
    if (canary.status !== "passing") failures.push(`canary_${canary.status}`);
    if (!canary.gate_opened_at) failures.push("canary_gate_closed");
    const window = canary.sale_window;
    if (window?.starts_at !== SALE.startsAt || window?.ends_at !== SALE.endsAt)
      failures.push("sale_window_mismatch");
    if (
      window &&
      (window.during_hours !== SALE_HOURS.during || window.after_hours !== SALE_HOURS.after)
    ) {
      failures.push("sale_window_hours_mismatch");
    }
    const open = now >= Date.parse(SALE.startsAt) && now < Date.parse(SALE.endsAt);
    const expectedCadence = open ? SALE_HOURS.during : SALE_HOURS.after;
    if (canary.cadence_hours !== expectedCadence)
      failures.push(`cadence_${canary.cadence_hours}_expected_${expectedCadence}`);
    if (since !== undefined && !(Date.parse(canary.last_run_at) >= since))
      pending.push("canary_not_run_since");
  }
  return {
    check: "health",
    environment,
    state: stateOf(failures, pending),
    failures,
    pending,
    commit: body?.commit ?? null,
    canary: canary && {
      status: canary.status,
      last_run_at: canary.last_run_at,
      streak_started_at: canary.streak_started_at ?? null,
      streak_runs: canary.streak_runs,
      cadence_hours: canary.cadence_hours,
      sale_window: canary.sale_window,
    },
  };
}

export async function checkCalendar(environment, { now, key }, request = fetch) {
  const failures = [];
  const expected =
    now >= Date.parse(SALE.endsAt)
      ? "ended"
      : now >= Date.parse(SALE.startsAt)
        ? "active"
        : "upcoming";
  const regions = {};
  for (const region of REGIONS) {
    const { status, body } = await getJson(
      request,
      `${HOSTS[environment]}/v1/prices/sale-calendar?region=${region}`,
      {
        Authorization: `Bearer ${key}`,
      },
    );
    const event = body?.data?.find?.((row) => row.id === SALE.id);
    regions[region] = { status, errorCode: body?.error?.code ?? null, state: event?.state ?? null };
    if (status !== 200)
      failures.push(`${region}_http_${status}${body?.error?.code ? `_${body.error.code}` : ""}`);
    else if (!event) failures.push(`${region}_event_missing`);
    else if (event.startsAt !== SALE.startsAt || event.endsAt !== SALE.endsAt)
      failures.push(`${region}_window_mismatch`);
    else if (event.state !== expected)
      failures.push(`${region}_state_${event.state}_expected_${expected}`);
  }
  return {
    check: "calendar",
    environment,
    state: stateOf(failures, []),
    failures,
    pending: [],
    expected,
    regions,
  };
}

export async function checkSignups(environment, { token, url }, request = fetch) {
  const { status, body } = await getJson(request, `${url}/v1/admin/funnel`, {
    Authorization: `Bearer ${token}`,
  });
  const failures = [];
  const opening = body?.saleSignupCohort?.openingHours;
  const attempts = opening?.signupAttempts;
  const counted = Number.isSafeInteger(attempts) && attempts >= 0;
  if (status !== 200) failures.push(`funnel_http_${status}`);
  else if (opening?.from !== SIGNUP_OPENING.from || opening?.to !== SIGNUP_OPENING.to)
    failures.push("opening_window_mismatch");
  else if (opening.status === "unavailable") failures.push("signup_tracking_unavailable");
  else if (opening.status !== "pending" && opening.status !== "reported")
    failures.push(`signup_status_${opening.status}`);
  else if (opening.status === "reported" && !counted) failures.push("signup_count_invalid");
  return {
    check: "signups",
    environment,
    state: stateOf(failures, []),
    failures,
    pending: [],
    openingStatus: opening?.status ?? null,
    signupAttempts: counted ? attempts : null,
  };
}

function parseArgs(argv) {
  const [check, environment, ...rest] = argv;
  if (!["health", "calendar", "signups"].includes(check) || !(environment in HOSTS)) {
    throw new Usage(
      "Usage: node scripts/check-sale-opening.mjs <health|calendar|signups> <production|staging> [--since <ISO UTC>] [--now <ISO UTC>]",
    );
  }
  const options = {};
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i];
    const time = Date.parse(rest[i + 1] ?? "");
    if (
      (name !== "--since" && name !== "--now") ||
      (name === "--since" && check !== "health") ||
      !Number.isFinite(time)
    ) {
      throw new Usage("Invalid option. Use --since <ISO UTC> with health, or --now <ISO UTC>.");
    }
    options[name.slice(2)] = time;
  }
  return { check, environment, ...options };
}

export async function run(argv, env, { request = fetch, clock = Date.now } = {}) {
  const { check, environment, since, now = clock() } = parseArgs(argv);
  if (check === "health") return checkHealth(environment, { now, since }, request);
  if (check === "calendar") {
    if (!env.GDA_SMOKE_STARTER_KEY)
      throw new Usage("Set GDA_SMOKE_STARTER_KEY to a Starter key for the target environment.");
    return checkCalendar(environment, { now, key: env.GDA_SMOKE_STARTER_KEY }, request);
  }
  if (!env.GDA_ADMIN_TOKEN || env.GDA_URL !== HOSTS[environment]) {
    throw new Usage("Set GDA_ADMIN_TOKEN and a GDA_URL that matches the target environment.");
  }
  return checkSignups(environment, { token: env.GDA_ADMIN_TOKEN, url: env.GDA_URL }, request);
}

if (import.meta.main) {
  try {
    const report = await run(process.argv.slice(2), process.env);
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = EXIT[report.state];
  } catch (error) {
    if (!(error instanceof Usage)) throw error;
    console.error(error.message);
    process.exitCode = EXIT.usage;
  }
}
