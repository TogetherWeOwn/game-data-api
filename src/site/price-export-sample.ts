export const PRICE_EXPORT_SAMPLE_PATH = "/docs/price-export.mjs";

export const PRICE_EXPORT_SAMPLE = String.raw`// Run on a server with Node.js 24 and GDA_KEY in the process environment.
import { createWriteStream } from "node:fs";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as wait } from "node:timers/promises";

const filename = "steam-price-drops.ndjson";
const maxLinkRequests = 6;
const maxLineBytes = 64 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });
let requests = 0;

class RecipeError extends Error {}

function apiOrigin() {
  const url = URL.parse(process.env.GDA_ORIGIN ?? "https://game-data-api-production.5150.workers.dev");
  const loopback = url?.protocol === "http:" && url.hostname === "127.0.0.1";
  if (!url || (url.protocol !== "https:" && !loopback) || url.href !== url.origin + "/") {
    throw new RecipeError("Set GDA_ORIGIN to an HTTPS origin or a loopback test origin.");
  }
  return url.origin;
}

const count = (value) => Number.isSafeInteger(value) && value >= 0;
const iso = (value) => typeof value === "string" && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;

function validateRow(line) {
  let row;
  try {
    row = JSON.parse(utf8.decode(line));
  } catch {
    throw new RecipeError("Invalid UTF-8 or JSON in the export.");
  }
  const storeUrl = typeof row?.store_url === "string" && URL.parse(row.store_url);
  if (!row || row.store !== "steam" || row.store_name !== "Steam" ||
      storeUrl?.origin !== "https://store.steampowered.com" || storeUrl.username || storeUrl.password ||
      typeof row.game_id !== "string" || !row.game_id ||
      typeof row.store_product_id !== "string" || !/^\d+$/.test(row.store_product_id) ||
      typeof row.region !== "string" || !/^[a-z]{2}$/.test(row.region) ||
      typeof row.currency !== "string" || !/^[A-Z]{3}$/.test(row.currency) || !count(row.exponent) ||
      !count(row.previous_minor) || !count(row.final_minor) || !count(row.drop_minor) ||
      row.drop_minor === 0 || row.previous_minor - row.final_minor !== row.drop_minor || !iso(row.observed_at)) {
    throw new RecipeError("The export contains a row outside the Steam price-drop schema.");
  }
}

async function* checkedChunks(source, meta) {
  let bytes = 0;
  let rows = 0;
  let used = 0;
  const line = new Uint8Array(maxLineBytes);
  for await (const chunk of source) {
    bytes += chunk.length;
    if (bytes > meta.bytes) throw new RecipeError("The export exceeded its advertised size.");
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      if (used + end - start > line.length) throw new RecipeError("An export row exceeded 64 KiB.");
      line.set(chunk.subarray(start, end), used);
      used += end - start;
      if (newline === -1) break;
      validateRow(line.subarray(0, used));
      if (++rows > meta.rows) throw new RecipeError("The export exceeded its advertised row count.");
      used = 0;
      start = end + 1;
    }
    yield chunk;
  }
  if (used || bytes !== meta.bytes || rows !== meta.rows) {
    throw new RecipeError("The export ended before its advertised bytes and rows were complete.");
  }
}

async function save(response, meta) {
  if (!response.body || response.headers.get("Content-Type")?.split(";")[0] !== "application/x-ndjson") {
    throw new RecipeError("Expected an NDJSON download.");
  }
  const temp = await mkdtemp(".gda-export-");
  const partial = join(temp, filename);
  try {
    await pipeline(response.body, (source) => checkedChunks(source, meta), createWriteStream(partial, { mode: 0o600 }));
    await rename(partial, filename);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function main() {
  const origin = apiOrigin();
  const key = process.env.GDA_KEY;
  if (!key) throw new RecipeError("Set GDA_KEY in your server environment.");
  const get = (url, timeout) => {
    requests++;
    return fetch(url, { headers: { Authorization: "Bearer " + key }, redirect: "error", signal: AbortSignal.timeout(timeout) });
  };
  const errorCode = async (response) => (await response.json().catch(() => null))?.error?.code;
  let renewed = false;
  for (let attempt = 1; attempt <= maxLinkRequests; attempt++) {
    const link = await get(origin + "/v1/exports/prices", 15_000);
    if (link.status === 202) {
      const header = link.headers.get("Retry-After") ?? "";
      const seconds = Number(header);
      await link.body?.cancel();
      if (attempt === maxLinkRequests || !/^\d+$/.test(header) || seconds < 1 || seconds > 60) break;
      await wait(seconds * 1000);
      continue;
    }
    if (link.status === 403 && await errorCode(link) === "entitlement_required") {
      throw new RecipeError("Price exports require Pro or Business. Contact us to change plans at " + origin + "/contact.");
    }
    if (link.status !== 200) throw new RecipeError("Link request failed (HTTP " + link.status + ").");
    const meta = await link.json();
    const url = typeof meta?.download_url === "string" && URL.parse(meta.download_url);
    if (meta?.status !== "ready" || meta.dataset !== "prices" || meta.format !== "ndjson" ||
        meta.schema_version !== 1 || !count(meta.rows) || !count(meta.bytes) || !iso(meta.as_of) || !iso(meta.expires_at) ||
        !url || url.origin !== origin || url.username || url.password || url.hash ||
        !/^\/v1\/exports\/prices\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(url.pathname)) {
      throw new RecipeError("Unexpected price export metadata or download destination.");
    }
    const file = await get(url, 120_000);
    if (!renewed && attempt < maxLinkRequests && file.status === 403 &&
        await errorCode(file) === "invalid_export_signature") {
      renewed = true;
      continue;
    }
    if (file.status !== 200) throw new RecipeError("Download failed (HTTP " + file.status + ").");
    await save(file, meta);
    console.log("Saved " + meta.rows + " rows (" + meta.bytes + " bytes) to " + filename + " as of " + meta.as_of + ".");
    return;
  }
  throw new RecipeError("Export preparation exceeded the retry limits. Try again on your next scheduled run.");
}

try {
  await main();
} catch (error) {
  // Fetch errors can include the signed URL. Print only messages controlled by this sample.
  console.error(error instanceof RecipeError ? error.message : "Export failed while reading or writing data.");
  process.exitCode = 1;
} finally {
  console.log("API requests: " + requests);
}
`;
