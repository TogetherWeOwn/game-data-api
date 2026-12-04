const [databaseId, mode] = process.argv.slice(2);
const { CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN } = process.env;
if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(databaseId) || !["auto", "disabled"].includes(mode) ||
    !/^[\da-f]{32}$/.test(CLOUDFLARE_ACCOUNT_ID) || !CLOUDFLARE_API_TOKEN) {
  throw new Error("D1 replica setup requires a database ID, account, token and auto or disabled mode");
}

const url = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/d1/database/${databaseId}`;
async function request(method, body) {
  const response = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}`, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const payload = await response.json();
  if (!response.ok || payload.success !== true || payload.result?.uuid !== databaseId) {
    throw new Error(`D1 replica setup failed (${method}, HTTP ${response.status})`);
  }
  return payload.result.read_replication?.mode;
}

if (await request("GET") !== mode) {
  if (await request("PATCH", { read_replication: { mode } }) !== mode) {
    throw new Error("Cloudflare did not confirm the requested D1 replica mode");
  }
}
console.log(`D1 read replication: ${mode}`);
