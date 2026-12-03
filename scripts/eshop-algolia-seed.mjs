#!/usr/bin/env node
// Measures Nintendo's Algolia store index and writes src/stores/eshop/seeds.json: slices of each
// region's catalog that each hold at most SLICE_TARGET hits, so a normal sweep never hits the
// 1,000-hit cap. Run by hand when overflow splits start showing up in the store's health record:
//   node scripts/eshop-algolia-seed.mjs
// Uses only count queries (hitsPerPage=0) against the public search-only key nintendo.com ships.
// The facet list must match SLICE_FACETS in src/stores/eshop/plan.ts (a unit test checks every
// seed row against it).
import { writeFileSync } from "node:fs";

const APP = "U3B6GR4UA3";
const KEY = "a29c6927638bfd8cee23993e51e721c9";
const REGIONS = { us: "store_all_products_en_us", ca: "store_all_products_en_ca" };
const SLICE_TARGET = 900;
const MAX_MINOR = 100_000;
const FACETS = [
  ["contentRatingCode", ["E", "E10", "T", "M", "RP"]],
  ["dlcType", ["Individual", "ROM Bundle", "Bundle"]],
  ["corePlatforms", ["Nintendo Switch", "Nintendo Switch 2", "iOS / Android"]],
  ["playerCount", ["Single player", "2+", "3+", "4+"]],
  [
    "gameGenreLabels",
    ["Action", "Adventure", "Application", "Education", "Fighting", "Music", "Narrative adventure", "Party", "Pinball",
      "Puzzle", "Racing", "Role playing", "Shooting", "Simulation", "Sports", "Strategy", "Tabletop", "Training"],
  ],
];

const amount = (minor) => (minor / 100).toFixed(2);
const quote = (v) => `"${v.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

function filters(scope, lo, hi, facets) {
  const parts = ["topLevelCategory:Games"];
  if (scope === "deals") parts.push("topLevelFilters:Deals");
  parts.push(`eshopDetails.regularPrice:${amount(lo)} TO ${amount(hi)}`);
  facets.forEach((value, depth) => {
    const [attribute, values] = FACETS[depth];
    parts.push(value === null ? values.map((v) => `NOT ${attribute}:${quote(v)}`).join(" AND ") : `${attribute}:${quote(value)}`);
  });
  return parts.join(" AND ");
}

let calls = 0;
async function count(index, filter) {
  calls++;
  const params = new URLSearchParams({ query: "", hitsPerPage: "0", filters: filter, analytics: "false" });
  const response = await fetch(`https://${APP.toLowerCase()}-dsn.algolia.net/1/indexes/${index}?${params}`, {
    headers: { "x-algolia-application-id": APP, "x-algolia-api-key": KEY },
  });
  if (!response.ok) throw new Error(`${response.status} for ${filter}`);
  return (await response.json()).nbHits;
}

async function measure(index, scope) {
  const leaves = [];
  async function bisect(lo, hi) {
    const n = await count(index, filters(scope, lo, hi, []));
    if (n <= SLICE_TARGET || lo === hi) return void leaves.push([lo, hi, n]);
    const mid = Math.floor((lo + hi) / 2);
    await bisect(lo, mid);
    await bisect(mid + 1, hi);
  }
  await bisect(0, MAX_MINOR);

  // Merge neighbouring ranges while the merged slice stays under the target.
  const merged = [];
  for (const [lo, hi, n] of leaves) {
    const last = merged.at(-1);
    if (last && n <= SLICE_TARGET && last.n + n <= SLICE_TARGET && last.facets.length === 0) {
      last.hi = hi;
      last.n += n;
    } else {
      merged.push({ lo, hi, n, facets: [] });
    }
  }

  // Cut single prices that are still too big by facet, depth first.
  const rows = [];
  // Every branch is kept, empty ones too: a title listed later at a rating or type that had no
  // titles when measured must still fall in some slice.
  async function cut(slice) {
    if (slice.n <= SLICE_TARGET || slice.facets.length === FACETS.length) {
      if (slice.n > 1000) console.warn(`still over the cap: ${filters(scope, slice.lo, slice.hi, slice.facets)}`);
      return void rows.push(slice.facets.length ? [slice.lo, slice.hi, slice.facets] : [slice.lo, slice.hi]);
    }
    for (const value of [...FACETS[slice.facets.length][1], null]) {
      const facets = [...slice.facets, value];
      await cut({ ...slice, facets, n: await count(index, filters(scope, slice.lo, slice.hi, facets)) });
    }
  }
  for (const slice of merged) {
    await cut(slice);
  }
  return rows;
}

const seeds = {};
for (const [code, index] of Object.entries(REGIONS)) {
  seeds[code] = { all: await measure(index, "all"), deals: await measure(index, "deals") };
  console.log(`${code}: ${seeds[code].all.length} catalog slices, ${seeds[code].deals.length} deal slices`);
}
writeFileSync(new URL("../src/stores/eshop/seeds.json", import.meta.url), `${JSON.stringify(seeds)}\n`);
console.log(`count queries: ${calls}; measured ${new Date().toISOString()}`);
