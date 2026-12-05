#!/usr/bin/env node
// Keyed synthetic probe. Run every 5 minutes on the ops host under flock, with the same OpenMausBot
// alert channel and per-environment state file as check-store-health.mjs.
//
// Each run makes at most three read-only requests, each with a 10 s timeout and no redirects:
//   health   GET /v1/health                              no key, must be 200
//   starter  GET /v1/prices/steam/1245620?region=us      Starter key, must be 200 with a JSON `prices` array
//   free     the same path with the Free key, at most once per 15 minutes
// A check pages once after two consecutive failed runs and sends one line when it recovers.
import { execFile } from "node:child_process";
import { chmod, readFile, rename, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);

export const TIMEOUT_MS = 10_000;
export const FAILURES_BEFORE_PAGE = 2;
export const FREE_INTERVAL_MS = 15 * 60_000;
export const PRICE_PATH = "/v1/prices/steam/1245620?region=us";
export const HEALTH_PATH = "/v1/health";
const USER_AGENT = "game-data-api-keyed-synthetic/1";
const KEY_ENV = { starter: "GDA_SMOKE_STARTER_KEY", free: "GDA_SMOKE_FREE_KEY" };

/** What each stable failure code means, as it appears in the page text. */
export const FAILURE_TEXT = {
  invalid_api_key: "the key was rejected",
  wrong_environment_key: "the key belongs to the other environment",
  missing_api_key: "the request carried no key",
  api_key_revoked: "the key was revoked",
  api_key_expired: "the key expired",
  http_401: "unrecognised error body",
  entitlement_required: "the plan lacks the entitlement",
  account_suspended: "the account is suspended",
  http_403: "unrecognised error body",
  quota_exceeded: "the key is out of monthly quota; the API is up, not an outage",
  rate_limited: "the key hit its per-minute rate limit; the API is up, not an outage",
  http_429: "unrecognised error body",
  server_error: "the API failed",
  unexpected_redirect: "the API redirected",
  timeout: "no answer within 10 seconds",
  network_error: "the request failed before an answer",
  malformed_json: "HTTP 200 with a body that is not JSON",
  empty_body: "HTTP 200 with an empty body",
  prices_missing: "HTTP 200 JSON without a `prices` array",
};

const KNOWN_CODES = { 401: ["invalid_api_key", "wrong_environment_key", "missing_api_key", "api_key_revoked", "api_key_expired"],
  403: ["entitlement_required", "account_suspended"], 429: ["quota_exceeded", "rate_limited"] };

const pass = (check, status) => ({ check, ok: true, code: null, status });
const fail = (check, code, status) => ({ check, ok: false, code, status });

function errorCode(text) {
  try {
    const code = JSON.parse(text)?.error?.code;
    return typeof code === "string" ? code : null;
  } catch {
    return null;
  }
}

/** Pure classification of one answer. `text` is the response body. */
export function classify(check, status, text) {
  if (status === 200) {
    if (check === "health") return pass(check, status);
    if (text.trim() === "") return fail(check, "empty_body", status);
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return fail(check, "malformed_json", status);
    }
    return Array.isArray(body?.prices) ? pass(check, status) : fail(check, "prices_missing", status);
  }
  if (status >= 300 && status < 400) return fail(check, "unexpected_redirect", status);
  if (status >= 500) return fail(check, "server_error", status);
  const known = KNOWN_CODES[status];
  if (known) {
    const code = errorCode(text);
    return fail(check, known.includes(code) ? code : `http_${status}`, status);
  }
  return fail(check, `http_${status}`, status);
}

/** One request. Never throws and never returns a key or a response body. */
export async function probe(check, origin, key, { fetchFn = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const headers = { Accept: "application/json", "User-Agent": USER_AGENT };
  if (key !== undefined) headers.Authorization = `Bearer ${key}`;
  try {
    const response = await fetchFn(new URL(check === "health" ? HEALTH_PATH : PRICE_PATH, origin), {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return classify(check, response.status, await response.text());
  } catch (error) {
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    return fail(check, timedOut ? "timeout" : "network_error", null);
  }
}

const floorMinute = (ms) => Math.floor(ms / 60_000) * 60_000;
const emptyCheck = () => ({ failures: 0, paged: false, code: null });

export function freshState() {
  return { version: 1, checks: {}, freeRanAt: null };
}

function validState(value) {
  const entry = (row) => row && Number.isInteger(row.failures) && row.failures >= 0 && typeof row.paged === "boolean" &&
    (row.code === null || typeof row.code === "string");
  return value?.version === 1 && value.checks && typeof value.checks === "object" &&
    Object.values(value.checks).every(entry) &&
    (value.freeRanAt === null || Number.isFinite(value.freeRanAt));
}

/** The free check runs at most once per 15 minutes; a clock that moved backwards makes it due again. */
export function freeDue(state, now) {
  return state.freeRanAt === null || floorMinute(now) - state.freeRanAt >= FREE_INTERVAL_MS || state.freeRanAt > now;
}

/**
 * Applies one run's results. Returns the next state and what to send. A page is owed once a check has
 * failed twice in a row and has not paged in this outage; a recovery is owed when a paged check passes.
 * `paged` only changes after delivery (see `settle`), so a failed send is retried on the next run.
 */
export function advance(state, results, now) {
  const checks = { ...state.checks };
  const pages = [];
  const recoveries = [];
  for (const result of results) {
    const before = checks[result.check] ?? emptyCheck();
    if (result.ok) {
      if (before.paged) recoveries.push(result.check);
      checks[result.check] = { failures: 0, paged: before.paged, code: null };
    } else {
      // A paged check that passed since (failures 0) but whose recovery never went out starts a new outage.
      const paged = before.paged && before.failures > 0;
      const failures = Math.min(before.failures + 1, FAILURES_BEFORE_PAGE);
      checks[result.check] = { failures, paged, code: result.code };
      if (failures >= FAILURES_BEFORE_PAGE && !paged) pages.push(result);
    }
  }
  const ranFree = results.some((result) => result.check === "free");
  return {
    state: { version: 1, checks, freeRanAt: ranFree ? floorMinute(now) : state.freeRanAt },
    pages,
    recoveries,
  };
}

/** Records a delivered page or recovery. */
export function settle(state, { pages = [], recoveries = [] }) {
  const checks = { ...state.checks };
  for (const { check } of pages) checks[check] = { ...checks[check], paged: true };
  for (const check of recoveries) checks[check] = { ...checks[check], paged: false };
  return { ...state, checks };
}

export function pageText(host, pages) {
  const lines = pages.map(({ check, code, status }) =>
    `${check}: ${code}${status ? ` (HTTP ${status})` : ""}: ${FAILURE_TEXT[code] ?? "unrecognised failure"}`);
  return `${lines.join("\n")}\nThe check failed on two runs in a row. Health: https://${host}${HEALTH_PATH} Price read: GET ${PRICE_PATH}`;
}

export function recoveryText(host, recoveries) {
  return `Keyed reads recovered at ${host}: ${recoveries.join(", ")} passing again.`;
}

async function readState(path, log) {
  try {
    const value = JSON.parse(await readFile(path, "utf8"));
    if (validState(value)) return value;
  } catch (error) {
    if (error.code === "ENOENT") return freshState();
  }
  log("Keyed synthetic state was unreadable and will be rebuilt");
  return freshState();
}

/** Atomic write with mode 0600. */
async function writeState(path, state) {
  const temporary = `${path}.tmp`;
  await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, path);
}

function openmausbotSender(env) {
  return async (title, text) => {
    await exec(env.OMB_CLI_BIN ?? "openmausbot", [
      "send", "--port", "8799", "Head of Engineering", "--task", "new", "--title", title, "--text", text,
    ], { timeout: 30_000 });
  };
}

class Usage extends Error {}

function parseArguments(argv, env) {
  const [base, statePath, mode, ...extra] = argv;
  if (!base || !statePath || extra.length > 0 || (mode !== undefined && mode !== "--dry-run")) {
    throw new Usage("Usage: check-keyed-synthetic.mjs <API URL> <state file> [--dry-run]");
  }
  let origin;
  try {
    const url = new URL(base);
    const loopback = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if ((url.protocol !== "https:" && !loopback) || url.username || url.password) throw new Error();
    origin = url.origin;
  } catch {
    throw new Usage("The API URL must be an https origin without credentials.");
  }
  const keys = {};
  for (const [check, name] of Object.entries(KEY_ENV)) {
    const key = env[name];
    if (!key || !/^[\x21-\x7e]+$/.test(key)) throw new Usage(`Set ${name} to the ${check} key for this environment.`);
    keys[check] = key;
  }
  return { origin, statePath, dryRun: mode === "--dry-run", keys };
}

/**
 * One run. `deps`: fetchFn, send (title, text), now, log, timeoutMs. Returns a report; it only throws on
 * usage errors and on a failed state write.
 */
export async function main(argv, env, deps = {}) {
  const { origin, statePath, dryRun, keys } = parseArguments(argv, env);
  const { fetchFn = fetch, now = Date.now(), log = (line) => console.error(line), timeoutMs = TIMEOUT_MS } = deps;
  const send = deps.send ?? openmausbotSender(env);
  const host = new URL(origin).host;
  const state = await readState(statePath, log);

  const runFree = freeDue(state, now);
  const options = { fetchFn, timeoutMs };
  const results = await Promise.all([
    probe("health", origin, undefined, options),
    probe("starter", origin, keys.starter, options),
    ...(runFree ? [probe("free", origin, keys.free, options)] : []),
  ]);
  const checks = results.map(({ check, ok, code, status }) => ({ check, state: ok ? "pass" : "fail", code, status }));
  if (!runFree) checks.push({ check: "free", state: "skipped", code: null, status: null });
  log(`keyed-synthetic ${host} ${checks.map((c) => `${c.check}=${c.state === "fail" ? `fail:${c.code}` : c.state}`).join(" ")}`);
  if (dryRun) return { host, dryRun: true, checks, failed: checks.some((c) => c.state === "fail"), delivery: "skipped" };

  const step = advance(state, results, now);
  let next = step.state;
  let delivery = "ok";
  if (step.pages.length > 0) {
    try {
      await send(`Game Data API keyed reads failing at ${host}`, pageText(host, step.pages));
      next = settle(next, { pages: step.pages });
    } catch {
      log("keyed-synthetic alert delivery failed");
      delivery = "failed";
    }
  }
  if (step.recoveries.length > 0) {
    try {
      await send(`Game Data API keyed reads recovered at ${host}`, recoveryText(host, step.recoveries));
      next = settle(next, { recoveries: step.recoveries });
    } catch {
      log("keyed-synthetic alert delivery failed");
      delivery = "failed";
    }
  }
  await writeState(statePath, next);
  return { host, dryRun: false, checks, failed: results.some((r) => !r.ok), delivery };
}

if (import.meta.main) {
  try {
    const report = await main(process.argv.slice(2), process.env);
    if (report.dryRun) console.log(JSON.stringify(report, null, 2));
    // A failed check or a failed alert shows in the cron log; the dry run always exits 0.
    process.exitCode = !report.dryRun && (report.failed || report.delivery === "failed") ? 1 : 0;
  } catch (error) {
    // Delivery diagnostics can contain the ops client's response, and a key must never reach a log.
    console.error(error instanceof Usage ? error.message : "Keyed synthetic probe failed");
    process.exitCode = error instanceof Usage ? 2 : 1;
  }
}
