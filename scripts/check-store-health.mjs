#!/usr/bin/env node
// Run every 15 minutes on the ops host under flock. Uses the same Head of Engineering alert channel
// as t3-disk-alert. State is local to the monitored environment, with one alert per outage.
import { execFile } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const failuresBeforeAlert = 4;

function storeIncidents(prices, previousStale) {
  const rows = Object.entries(prices ?? {});
  const valid = rows.length > 0 && rows.every(([store, row]) =>
    /^[a-z0-9]+$/.test(store) &&
    ["pending", "warming", "fresh", "stale", "unknown"].includes(row?.price_freshness) &&
    (row.canary === null || ["pending", "passing", "failing"].includes(row.canary?.status)),
  );
  if (!valid) throw new Error("Store health is unavailable");

  const freshnessUnavailable = rows.some(([, row]) => row.price_freshness === "unknown");
  return {
    stale: freshnessUnavailable ? previousStale : rows.filter(([, row]) => row.price_freshness === "stale").map(([store]) => store).sort(),
    failingCanaries: rows.filter(([, row]) => row.canary?.status === "failing").map(([store]) => store).sort(),
    freshnessUnavailable,
  };
}

export async function checkStoreHealth(state, getPrices, notifyStores, notifyMonitorFailure) {
  let next = state;
  try {
    const { stale, failingCanaries, freshnessUnavailable } = storeIncidents(await getPrices(), state.stale);
    const newlyStale = stale.filter((store) => !state.stale.includes(store));
    const newlyFailing = failingCanaries.filter((store) => !state.failingCanaries?.includes(store));
    if (newlyStale.length > 0 || newlyFailing.length > 0) await notifyStores({ stale: newlyStale, failingCanaries: newlyFailing });
    next = { ...state, stale, failingCanaries };
    // Canary state comes directly from D1 and can alert even while the freshness snapshot is missing.
    if (freshnessUnavailable) throw new Error("Store price freshness is unavailable");
    return { state: { ...next, failures: 0 }, failed: false };
  } catch {
    let failures = Math.min(state.failures + 1, failuresBeforeAlert);
    if (failures === failuresBeforeAlert && state.failures < failuresBeforeAlert) {
      try {
        await notifyMonitorFailure();
      } catch {
        // Keep the notification due if delivery failed.
        failures -= 1;
      }
    }
    return { state: { ...next, failures }, failed: true };
  }
}

async function main() {
  const [base, statePath, mode] = process.argv.slice(2);
  if (!base || !statePath || (mode !== undefined && mode !== "--dry-run")) {
    throw new Error("Usage: check-store-health.mjs <API URL> <state file> [--dry-run]");
  }
  const url = new URL("/v1/health", base);
  const getPrices = async () => {
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: "error" });
    if (!response.ok) throw new Error(`Store health returned HTTP ${response.status}`);
    return (await response.json()).prices;
  };

  let state = { stale: [], failingCanaries: [], failures: 0 };
  let unreadableState = false;
  try {
    const previous = JSON.parse(await readFile(statePath, "utf8"));
    if (!Array.isArray(previous?.stale) ||
      (previous.failingCanaries !== undefined && !Array.isArray(previous.failingCanaries)) ||
      !Number.isInteger(previous.failures) || previous.failures < 0) {
      throw new SyntaxError("Invalid store health state");
    }
    state = previous;
  } catch (error) {
    if (error instanceof SyntaxError) unreadableState = true;
    else if (error.code !== "ENOENT") throw error;
  }
  if (mode === "--dry-run") {
    const prices = await getPrices();
    const incidents = storeIncidents(prices, state.stale);
    console.log(JSON.stringify({ monitored: Object.keys(prices).length, ...incidents }));
    return;
  }
  const send = async (title, text) => {
    await exec(process.env.OMB_CLI_BIN ?? "openmausbot", [
      "send", "--port", "8799", "Head of Engineering", "--task", "new",
      "--title", title, "--text", text,
    ], { timeout: 30_000 });
  };
  if (unreadableState) console.error("Store health state was unreadable and will be rebuilt");
  const result = await checkStoreHealth(
    state,
    getPrices,
    ({ stale, failingCanaries }) => {
      const details = [];
      if (failingCanaries.length > 0) details.push(`Live route canary failed for ${failingCanaries.join(", ")}. See price_canary_failed in Workers Logs.`);
      if (stale.length > 0) details.push(`No fresh price for 24 hours for ${stale.join(", ")}.`);
      return send(`Game Data API store health at ${url.host}`, `${details.join("\n")}\nHealth: ${url.href}`);
    },
    () => send(
      "Game Data API store health monitor failing",
      `Four consecutive store health checks failed for ${url.host}. Check ${url.href}, the freshness cron and the ops monitor log.`,
    ),
  );
  if (unreadableState || JSON.stringify(result.state) !== JSON.stringify(state)) {
    const temporary = `${statePath}.tmp`;
    await writeFile(temporary, JSON.stringify(result.state), { mode: 0o600 });
    await rename(temporary, statePath);
  }
  if (result.failed) throw new Error("Store health check failed");
}

if (import.meta.main) {
  await main().catch((error) => {
    // Delivery diagnostics can contain the ops client's response. Log only the exit status.
    console.error(Number.isInteger(error.code) ? `Store health alert exited ${error.code}` : "Store health check failed");
    process.exitCode = 1;
  });
}
