#!/usr/bin/env node
// Cross-checks prices served by the Game Data API against Steam's live store JSON.
//
// Independent of the engine on purpose: it asks Steam for one app at a time with the full
// appdetails payload (not the batched price_overview filter the engine uses) and converts
// amounts with Intl's currency digits (not the engine's exponent table).
//
// Usage: GDA_API_KEY=... [GDA_ADMIN_TOKEN=...] node scripts/verify-steam-sample.mjs --api https://<staging host> [--sample 200]
//          [--seed 1] [--regions us,gb,de,jp,br,ca] [--pace-ms 1600] [--out proof.json]

import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: {
    api: { type: "string" },
    sample: { type: "string", default: "200" },
    seed: { type: "string", default: String(Date.now()) },
    regions: { type: "string", default: "us,gb,de,jp,br,ca" },
    "pace-ms": { type: "string", default: "1600" },
    out: { type: "string" },
  },
});
if (!args.api) {
  console.error("--api is required");
  process.exit(2);
}
const api = args.api.replace(/\/$/, "");
const regions = args.regions.split(",");
const sampleSize = Number(args.sample);
const paceMs = Number(args["pace-ms"]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// mulberry32: a seeded PRNG so a sample can be reproduced.
function prng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Credentials come from the environment, never the command line: GDA_API_KEY for the price
// routes and GDA_ADMIN_TOKEN (optional) for /v1/prices/status. They go only to --api.
const apiKey = process.env.GDA_API_KEY;
if (!apiKey) {
  console.error("set GDA_API_KEY to an API key for --api");
  process.exit(2);
}
const adminToken = process.env.GDA_ADMIN_TOKEN;

async function getJson(url, attempts = 4, token) {
  for (let attempt = 1; ; attempt += 1) {
    const headers = { Accept: "application/json", "User-Agent": "Mozilla/5.0" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(url, { headers, redirect: "error" });
    if (response.ok) {
      return response.json();
    }
    if (attempt >= attempts || ![429, 500, 502, 503].includes(response.status)) {
      throw new Error(`${response.status} for ${url}`);
    }
    await sleep(30_000 * attempt);
  }
}

const tracked = [];
for (let after = ""; ; ) {
  const page = await getJson(`${api}/v1/prices/steam?region=${regions[0]}&limit=1000&after=${after}`, 4, apiKey);
  tracked.push(...page.items.map((item) => item.productId));
  if (page.next === null) break;
  after = page.next;
}
if (!Number.isInteger(sampleSize) || sampleSize < 1) {
  console.error("--sample must be a positive integer");
  process.exit(2);
}
if (tracked.length === 0) {
  console.error("the API lists no tracked products: nothing to verify");
  process.exit(1);
}
const random = prng(Number(args.seed));
const pool = [...tracked];
const target = Math.min(sampleSize, pool.length);
const sample = [];
while (sample.length < target) {
  sample.push(pool.splice(Math.floor(random() * pool.length), 1)[0]);
}
console.error(`tracked=${tracked.length} sample=${sample.length} regions=${regions.join(",")} seed=${args.seed}`);

const minorDigits = (currency) =>
  new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits;

// Steam's single-app answer as a state, or "malformed" (which never counts as agreement).
function steamState(entry) {
  if (typeof entry !== "object" || entry === null) return { status: "malformed", reason: "missing_entry" };
  if (entry.success === false) return { status: "unavailable" };
  if (entry.success !== true || typeof entry.data !== "object" || entry.data === null || Array.isArray(entry.data)) {
    return { status: "malformed", reason: "unexpected_shape" };
  }
  const overview = entry.data.price_overview;
  if (overview === undefined) return { status: "no_price" };
  if (
    typeof overview !== "object" ||
    overview === null ||
    typeof overview.currency !== "string" ||
    !Number.isInteger(overview.initial) ||
    !Number.isInteger(overview.final) ||
    !Number.isInteger(overview.discount_percent)
  ) {
    return { status: "malformed", reason: "unexpected_price_overview" };
  }
  const scale = 10 ** (2 - minorDigits(overview.currency));
  return {
    status: "priced",
    currency: overview.currency,
    initialMinor: overview.initial / scale,
    finalMinor: overview.final / scale,
    discountPercent: overview.discount_percent,
  };
}

function ourState(price) {
  if (!price) return { status: "missing" };
  if (price.status !== "priced") return { status: price.status };
  const { currency, initialMinor, finalMinor, discountPercent } = price.price;
  return { status: "priced", currency, initialMinor, finalMinor, discountPercent };
}

const comparisons = [];
const startedAt = new Date().toISOString();
for (const [index, appid] of sample.entries()) {
  const ours = await getJson(`${api}/v1/prices/steam/${appid}`, 4, apiKey);
  for (const region of regions) {
    const entry = (await getJson(`https://store.steampowered.com/api/appdetails?appids=${appid}&cc=${region}`))[appid];
    const checkedAt = new Date().toISOString();
    const served = ours.prices.find((price) => price.region === region);
    const expected = steamState(entry);
    const actual = ourState(served);
    comparisons.push({
      appid,
      region,
      match: expected.status !== "malformed" && JSON.stringify(expected) === JSON.stringify(actual),
      expected,
      actual,
      ourCheckedAt: served?.checkedAt ?? null,
      ourChangedAt: served?.changedAt ?? null,
      steamCheckedAt: checkedAt,
    });
    await sleep(paceMs);
  }
  if ((index + 1) % 10 === 0) {
    const bad = comparisons.filter((c) => !c.match).length;
    console.error(`${index + 1}/${sample.length} apps, ${comparisons.length} comparisons, ${bad} mismatches`);
  }
}

// A pass needs the full sample, priced comparisons, and every requested region covered.
const pricedByRegion = new Map(regions.map((region) => [region, 0]));
for (const c of comparisons) {
  if (c.expected.status === "priced") pricedByRegion.set(c.region, pricedByRegion.get(c.region) + 1);
}
const coverageProblems = [
  ...(sample.length < sampleSize ? [`sampled ${sample.length} of ${sampleSize} requested apps`] : []),
  ...[...pricedByRegion].filter(([, count]) => count === 0).map(([region]) => `no priced comparison in ${region}`),
];
const status = adminToken ? await getJson(`${api}/v1/prices/status?days=3`, 4, adminToken) : null;
const mismatches = comparisons.filter((c) => !c.match);
const report = {
  startedAt,
  finishedAt: new Date().toISOString(),
  api,
  seed: Number(args.seed),
  tracked: tracked.length,
  sampleApps: sample.length,
  regions,
  comparisons: comparisons.length,
  pricedComparisons: comparisons.filter((c) => c.expected.status === "priced").length,
  pricedByRegion: Object.fromEntries(pricedByRegion),
  coverageProblems,
  mismatches: mismatches.length,
  mismatchDetails: mismatches,
  sample,
  status,
};
const text = JSON.stringify(report, null, 2);
if (args.out) await writeFile(args.out, `${text}\n`);
console.log(JSON.stringify({ ...report, mismatchDetails: mismatches.slice(0, 20), sample: undefined, status: undefined }, null, 2));
if (coverageProblems.length > 0) console.error(`coverage: ${coverageProblems.join("; ")}`);
process.exit(mismatches.length === 0 && coverageProblems.length === 0 ? 0 : 1);
