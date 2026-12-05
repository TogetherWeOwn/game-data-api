// CI only, read-only: report whether the deploy token could attach a custom API hostname to
// the Worker and turn off Browser Integrity Check for /v1/* on it. Default Python urllib gets
// 403 error 1010 on workers.dev, whose zone settings the project cannot change.
// That needs, on the hostname's zone: Zone Read, DNS Edit, Workers Routes Edit and Config Rules Edit.
// Prints HTTP statuses only and never fails the job.
const { CLOUDFLARE_API_TOKEN } = process.env;
if (!CLOUDFLARE_API_TOKEN) throw new Error("CLOUDFLARE_API_TOKEN is not set");

async function status(path) {
  try {
    const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
      headers: { Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}` },
      signal: AbortSignal.timeout(20_000),
    });
    const payload = await response.json().catch(() => ({}));
    return { http: response.status, codes: (payload.errors ?? []).map((error) => error.code), result: payload.result };
  } catch (error) {
    return { http: 0, codes: [String(error)], result: undefined };
  }
}

const zones = await status("/zones?per_page=50");
const visible = Array.isArray(zones.result) ? zones.result : [];
console.log(`Zones visible to the deploy token: HTTP ${zones.http}, ${visible.length} zone(s) ${JSON.stringify(zones.codes)}`);
for (const zone of visible) {
  const reads = {
    dns: await status(`/zones/${zone.id}/dns_records?per_page=1`),
    workersRoutes: await status(`/zones/${zone.id}/workers/routes`),
    configRules: await status(`/zones/${zone.id}/rulesets/phases/http_config_settings/entrypoint`),
  };
  const summary = Object.entries(reads).map(([name, { http, codes }]) => `${name} ${http}${codes.length ? ` ${codes.join(",")}` : ""}`);
  console.log(`${zone.name}: ${summary.join("; ")}`);
}
if (zones.http === 200 && !visible.length) {
  console.log("::notice::The deploy token sees no zone, so it lacks Zone Read, DNS Edit, Workers Routes Edit and Config Rules Edit for a custom API hostname");
}
