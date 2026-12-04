#!/usr/bin/env node
// Run every 15 minutes on the ops host under flock. Uses the same Head of Engineering alert channel
// as t3-disk-alert. State is local to the monitored environment, with one alert per outage.
import { execFile } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const failuresBeforeAlert = 4;

export async function alertStaleStores(prices, previouslyAlerted, notify) {
  const rows = Object.entries(prices ?? {});
  const valid = rows.length > 0 && rows.every(([store, row]) =>
    /^[a-z0-9]+$/.test(store) && ["pending", "warming", "fresh", "stale"].includes(row?.price_freshness),
  );
  if (!valid) throw new Error("Store price freshness is unavailable");

  const stale = rows.filter(([, row]) => row.price_freshness === "stale").map(([store]) => store).sort();
  const newlyStale = stale.filter((store) => !previouslyAlerted.includes(store));
  if (newlyStale.length > 0) await notify(newlyStale);
  return stale;
}

export async function checkStoreHealth(state, getPrices, notifyStale, notifyMonitorFailure) {
  try {
    const stale = await alertStaleStores(await getPrices(), state.stale, notifyStale);
    return { state: { stale, failures: 0 }, failed: false };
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
    return { state: { ...state, failures }, failed: true };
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

  let state = { stale: [], failures: 0 };
  let unreadableState = false;
  try {
    const previous = JSON.parse(await readFile(statePath, "utf8"));
    if (!Array.isArray(previous?.stale) || !Number.isInteger(previous.failures) || previous.failures < 0) {
      throw new SyntaxError("Invalid store health state");
    }
    state = previous;
  } catch (error) {
    if (error instanceof SyntaxError) unreadableState = true;
    else if (error.code !== "ENOENT") throw error;
  }
  if (mode === "--dry-run") {
    const prices = await getPrices();
    const stale = await alertStaleStores(prices, state.stale, async () => {});
    console.log(JSON.stringify({ monitored: Object.keys(prices).length, stale }));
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
    (stores) => send(
      `Game Data API stale store prices (${stores.length})`,
      `No fresh price for 24 hours at ${url.host} for ${stores.join(", ")}. Health: ${url.href}`,
    ),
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
