export const PRICE_ALERT_RECEIVER_PATH = "/docs/examples/price-drop-receiver.mjs";
export const PRICE_ALERT_INBOX_SCHEMA = `CREATE TABLE IF NOT EXISTS price_drop_inbox (
  event_id TEXT PRIMARY KEY NOT NULL,
  payload TEXT NOT NULL,
  received_at INTEGER NOT NULL
);`;

// Served as a standalone Worker module. Keep its configuration in the quickstart below the webhook guide.
export const PRICE_ALERT_RECEIVER = String.raw`const PATH = "/price-drop";
const MAX_BODY_BYTES = 16 * 1024;
const MAX_CLOCK_SKEW_SECONDS = 300;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

async function readBody(request) {
  const body = new Uint8Array(MAX_BODY_BYTES);
  let length = 0;
  const reader = request.body?.getReader();
  if (!reader) return body.subarray(0, 0);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return body.subarray(0, length);
      if (length + value.length > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        return null;
      }
      body.set(value, length);
      length += value.length;
    }
  } finally {
    reader.releaseLock();
  }
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && env.GDA_ALERT_ID && env.GDA_CHALLENGE
        && path === "/.well-known/gda-price-alerts/" + env.GDA_ALERT_ID) {
      return new Response(null, {
        status: 204,
        headers: { "X-GDA-Webhook-Challenge": env.GDA_CHALLENGE, "Cache-Control": "no-store" },
      });
    }
    if (request.method !== "POST" || path !== PATH) return new Response(null, { status: 404 });
    if (!env.GDA_SIGNING_SECRET || !env.GDA_ALERT_ID) return new Response(null, { status: 503 });

    const timestamp = request.headers.get("X-GDA-Timestamp") ?? "";
    const signature = request.headers.get("X-GDA-Signature") ?? "";
    if (!/^\d{10}$/.test(timestamp) || !/^v1=[a-f0-9]{64}$/.test(signature)
        || Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > MAX_CLOCK_SKEW_SECONDS) {
      return new Response(null, { status: 401 });
    }

    const body = await readBody(request);
    if (body === null) return new Response(null, { status: 413 });
    const prefix = encoder.encode(timestamp + ".");
    const signed = new Uint8Array(prefix.length + body.length);
    signed.set(prefix);
    signed.set(body, prefix.length);
    const key = await crypto.subtle.importKey("raw", encoder.encode(env.GDA_SIGNING_SECRET),
      { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const mac = Uint8Array.from(signature.slice(3).match(/../g), (byte) => Number.parseInt(byte, 16));
    if (!await crypto.subtle.verify("HMAC", key, mac, signed)) return new Response(null, { status: 401 });

    let payload, event;
    try {
      payload = decoder.decode(body);
      event = JSON.parse(payload);
    } catch {
      return new Response(null, { status: 400 });
    }
    if (event?.type !== "price.drop" || event.alertId !== env.GDA_ALERT_ID
        || typeof event.id !== "string" || !event.id || event.id.length > 200
        || event.id !== request.headers.get("X-GDA-Event-Id")) {
      return new Response(null, { status: 422 });
    }

    // The durable insert is the work. The primary key also handles concurrent retries.
    await env.DB.prepare("INSERT INTO price_drop_inbox (event_id, payload, received_at) VALUES (?, ?, ?) "
      + "ON CONFLICT (event_id) DO NOTHING").bind(event.id, payload, Date.now()).run();
    return new Response(null, { status: 204 });
  },
};
`;
