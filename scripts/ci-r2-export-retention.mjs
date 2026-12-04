import { isDeepStrictEqual } from "node:util";

const [bucket] = process.argv.slice(2);
const { CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN } = process.env;
if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket ?? "") ||
    !/^[\da-f]{32}$/.test(CLOUDFLARE_ACCOUNT_ID ?? "") || !CLOUDFLARE_API_TOKEN) {
  throw new Error("Export retention requires an R2 bucket name, account and API token");
}

const prefix = "exports/v1/files/";
const rule = {
  id: "bulk-export-files-v1",
  enabled: true,
  conditions: { prefix },
  deleteObjectsTransition: { condition: { type: "Age", maxAge: 3 * 24 * 60 * 60 } },
};
const url = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/r2/buckets/${bucket}/lifecycle`;
async function request(method, rules) {
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}`,
      "Content-Type": "application/json",
      "cf-r2-data-catalog-check": "true",
    },
    body: rules && JSON.stringify({ rules }),
    signal: AbortSignal.timeout(20_000),
  });
  const payload = await response.json();
  if (!response.ok || payload.success !== true ||
      (method === "GET" && !Array.isArray(payload.result?.rules))) {
    throw new Error(`R2 lifecycle ${method} failed for ${bucket} (HTTP ${response.status})`);
  }
  return payload.result?.rules;
}

const rules = await request("GET");
const existing = rules.find((item) => item.id === rule.id);
if (existing && !isDeepStrictEqual(existing, rule)) {
  throw new Error(`R2 lifecycle rule ${rule.id} differs from the expected rule in ${bucket}`);
}
const overlap = rules.find((item) => {
  if (item.id === rule.id || !item.enabled || !item.deleteObjectsTransition) return false;
  const otherPrefix = item.conditions?.prefix ?? "";
  return prefix.startsWith(otherPrefix) || otherPrefix.startsWith(prefix);
});
if (overlap) throw new Error(`R2 lifecycle has another deletion rule for ${prefix} in ${bucket}`);

if (!existing) {
  // The R2 endpoint replaces the whole lifecycle configuration. Carry forward
  // every existing rule and verify the whole set before the Worker deploy.
  const expected = [...rules, rule];
  await request("PUT", expected);
  const installed = await request("GET");
  if (installed.length !== expected.length ||
      !expected.every((item) => isDeepStrictEqual(installed.find(({ id }) => id === item.id), item))) {
    throw new Error(`R2 lifecycle readback differed from the requested rules in ${bucket}`);
  }
}
console.log(`R2 lifecycle verified for ${bucket}: ${prefix} eligible for expiry at 3 days`);
