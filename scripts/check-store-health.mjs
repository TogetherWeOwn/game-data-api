#!/usr/bin/env node
// Run hourly on the ops host under flock. Uses the same Head of Engineering alert channel
// as t3-disk-alert. State is local to the monitored environment, with one alert per outage.
import { execFile } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);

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

async function main() {
  const [base, statePath, mode] = process.argv.slice(2);
  if (!base || !statePath || (mode !== undefined && mode !== "--dry-run")) {
    throw new Error("Usage: check-store-health.mjs <API URL> <state file> [--dry-run]");
  }
  const url = new URL("/v1/health", base);
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: "error" });
  if (!response.ok) throw new Error(`Store health returned HTTP ${response.status}`);
  const { prices } = await response.json();

  let previouslyAlerted = [];
  try {
    previouslyAlerted = JSON.parse(await readFile(statePath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const stale = await alertStaleStores(prices, previouslyAlerted, async (stores) => {
    if (mode === "--dry-run") return;
    await exec(process.env.OMB_CLI_BIN ?? "openmausbot", [
      "send", "--port", "8799", "Head of Engineering", "--task", "new",
      "--title", `Game Data API stale store prices (${stores.length})`,
      "--text", `No fresh price for 24 hours at ${url.host} for ${stores.join(", ")}. Health: ${url.href}`,
    ], { timeout: 30_000 });
  });
  if (mode === "--dry-run") {
    console.log(JSON.stringify({ monitored: Object.keys(prices).length, stale }));
    return;
  }
  if (JSON.stringify(stale) !== JSON.stringify(previouslyAlerted)) {
    const temporary = `${statePath}.tmp`;
    await writeFile(temporary, JSON.stringify(stale), { mode: 0o600 });
    await rename(temporary, statePath);
  }
}

if (import.meta.main) {
  await main().catch((error) => {
    // Delivery diagnostics can contain the ops client's response. Log only the exit status.
    console.error(Number.isInteger(error.code) ? `Store health alert exited ${error.code}` : "Store health check failed");
    process.exitCode = 1;
  });
}
