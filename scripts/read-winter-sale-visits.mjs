const HOST = "game-data-api-production.5150.workers.dev";
const PATH = "/steam-winter-sale";
const SOURCE = "steam-winter-sale-2026";
const TAGGING_ROLLOUT_DAY = "2026-12-05";
const SALE_OPEN = "2026-12-17T18:00:00Z";
const DAY_MS = 86_400_000;
const ANALYTICS_URL = "https://api.cloudflare.com/client/v4/graphql";
const FUNNEL_URL = `https://${HOST}/v1/admin/funnel`;

const pageLoadsQuery = `query WinterSalePageLoads($account: String!, $host: String!, $path: String!, $from: Time!, $to: Time!) {
  viewer { accounts(filter: { accountTag: $account }) {
    rumPageloadEventsAdaptiveGroups(limit: 2, filter: {
      requestHost: $host, requestPath: $path, datetime_geq: $from, datetime_lt: $to
    }) {
      dimensions { requestHost requestPath }
      count
    }
  } }
}`;

const iso = (ms) => new Date(ms).toISOString();
const validDay = (day) =>
  typeof day === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  Number.isFinite(Date.parse(day)) &&
  iso(Date.parse(day)).slice(0, 10) === day;
const validCount = (count) => Number.isSafeInteger(count) && count >= 0;

class ReadError extends Error {}

async function readJson(request, url, token, body) {
  let response;
  try {
    response = await request(url, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body && { "Content-Type": "application/json" }),
      },
      body: body && JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new ReadError("request failed");
  }
  if (!response.ok) throw new ReadError(`HTTP ${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new ReadError("invalid JSON");
  }
}

const unavailable = (error) => ({ status: "unavailable", count: null, reason: error.message });

async function pageLoads(request, account, token, from, to) {
  try {
    const data = await readJson(request, ANALYTICS_URL, token, {
      query: pageLoadsQuery,
      variables: { account, host: HOST, path: PATH, from, to },
    });
    if (data?.errors?.length || data?.success === false)
      throw new ReadError("GraphQL query failed");
    const accounts = data?.data?.viewer?.accounts;
    const rows = accounts?.[0]?.rumPageloadEventsAdaptiveGroups;
    if (
      !Array.isArray(accounts) ||
      accounts.length !== 1 ||
      !Array.isArray(rows) ||
      rows.length > 1
    ) {
      throw new ReadError("unexpected Web Analytics result");
    }
    if (rows.length === 0) return { status: "no_observations", count: null };
    const row = rows[0];
    if (
      row?.dimensions?.requestHost !== HOST ||
      row.dimensions.requestPath !== PATH ||
      !validCount(row.count)
    ) {
      throw new ReadError("unexpected Web Analytics row");
    }
    return { status: "reported", count: row.count };
  } catch (error) {
    if (!(error instanceof ReadError)) throw error;
    return unavailable(error);
  }
}

async function signupAttempts(request, token) {
  try {
    const funnel = await readJson(request, FUNNEL_URL, token);
    const cohort = funnel?.saleSignupCohort;
    if (
      funnel?.cohort !== "signup link creation day (UTC)" ||
      !validCount(funnel.windowDays) ||
      funnel.windowDays < 1 ||
      cohort?.source !== SOURCE ||
      !Array.isArray(cohort.data)
    )
      throw new ReadError("unexpected signup cohort");
    const byDay = new Map();
    for (const row of cohort.data) {
      if (!validDay(row?.day) || !validCount(row.signupAttempts) || byDay.has(row.day)) {
        throw new ReadError("invalid signup cohort row");
      }
      byDay.set(row.day, row.signupAttempts);
    }
    return { windowDays: funnel.windowDays, byDay, openingHours: cohort.openingHours };
  } catch (error) {
    if (!(error instanceof ReadError)) throw error;
    return { error: unavailable(error) };
  }
}

function attemptsForDay(day, today, cohort) {
  if (day < TAGGING_ROLLOUT_DAY) return { status: "before_tracking", count: null };
  if (cohort.error) return cohort.error;
  if ((today - Date.parse(day)) / DAY_MS >= cohort.windowDays)
    return { status: "outside_retention", count: null };
  const status = day === TAGGING_ROLLOUT_DAY ? "partial_tracking" : "reported";
  return { status, count: cohort.byDay.get(day) ?? 0 };
}

function attemptsForOpening(from, to, cohort) {
  if (cohort.error) return cohort.error;
  const opening = cohort.openingHours;
  if (opening?.from === from && opening.to === to) {
    if (opening.status === "reported" && validCount(opening.signupAttempts)) {
      return { status: "reported", count: opening.signupAttempts };
    }
    if (opening.status === "pending" && opening.signupAttempts === null)
      return { status: "pending", count: null };
  }
  return unavailable(new ReadError("opening-hour signup coverage unavailable"));
}

function conversion(pageLoads, acceptedSignups) {
  return {
    pageLoads,
    acceptedSignups,
    attemptsPer100PageLoads:
      pageLoads.count > 0 && acceptedSignups.status === "reported"
        ? (100 * acceptedSignups.count) / pageLoads.count
        : null,
  };
}

export async function readWinterSaleVisits(days, env, { now = Date.now(), request = fetch } = {}) {
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  if (
    !days.length ||
    new Set(days).size !== days.length ||
    days.some((day) => !validDay(day) || Date.parse(day) >= today)
  ) {
    throw new ReadError(
      "Usage: node scripts/read-winter-sale-visits.mjs YYYY-MM-DD [YYYY-MM-DD ...] (distinct completed UTC days)",
    );
  }
  const {
    CF_ACCOUNT_ID: account,
    CF_ANALYTICS_TOKEN: analyticsToken,
    GDA_ADMIN_TOKEN: adminToken,
  } = env;
  if (!/^[a-f0-9]{32}$/.test(account ?? "") || !analyticsToken || !adminToken) {
    throw new ReadError("Set CF_ACCOUNT_ID, CF_ANALYTICS_TOKEN and GDA_ADMIN_TOKEN");
  }

  const cohort = await signupAttempts(request, adminToken);
  const results = [];
  let openingHours = null;
  for (const day of days.toSorted()) {
    const from = iso(Date.parse(day));
    const to = iso(Date.parse(day) + DAY_MS);
    const measured = await pageLoads(request, account, analyticsToken, from, to);
    const acceptedSignups = attemptsForDay(day, today, cohort);
    results.push({ day, ...conversion(measured, acceptedSignups) });
    if (day === SALE_OPEN.slice(0, 10)) {
      const openingLoads = await pageLoads(request, account, analyticsToken, SALE_OPEN, to);
      openingHours = {
        from: SALE_OPEN,
        to,
        ...conversion(openingLoads, attemptsForOpening(SALE_OPEN, to, cohort)),
      };
    }
  }
  return {
    capturedAt: iso(now),
    host: HOST,
    path: PATH,
    signupSource: SOURCE,
    signupSourceStatus: cohort.error ?? { status: "available" },
    days: results,
    openingHours,
  };
}

if (import.meta.main) {
  try {
    const report = await readWinterSaleVisits(process.argv.slice(2), process.env);
    console.log(JSON.stringify(report, null, 2));
    if (
      report.signupSourceStatus.status === "unavailable" ||
      report.openingHours?.pageLoads.status === "unavailable" ||
      report.openingHours?.acceptedSignups.status === "unavailable" ||
      report.days.some((row) => row.pageLoads.status === "unavailable")
    )
      process.exitCode = 1;
  } catch (error) {
    console.error(
      error instanceof ReadError ? error.message : "Unable to read Winter Sale measurements",
    );
    process.exitCode = 1;
  }
}
