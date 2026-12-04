// Temporary workers.dev receiver for the isolated proof. The test-site sweep owns it.
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    const fixture = await env.DB.prepare("SELECT * FROM alert_proof_fixture LIMIT 1").first();
    if (!fixture) return new Response(null, { status: 404 });
    if (request.method === "GET" && path === `/.well-known/gda-price-alerts/${fixture.alert_id}`) {
      return new Response(null, { status: 204, headers: { "X-GDA-Webhook-Challenge": fixture.challenge } });
    }
    if (request.method !== "POST" || path !== "/price-drop") return new Response(null, { status: 404 });

    const timestamp = request.headers.get("X-GDA-Timestamp") ?? "";
    const signature = request.headers.get("X-GDA-Signature") ?? "";
    if (!/^\d{10}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300
      || !/^v1=[a-f0-9]{64}$/.test(signature)) return new Response(null, { status: 401 });
    const body = await request.text();
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", encoder.encode(fixture.secret),
      { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const mac = Uint8Array.from(signature.slice(3).match(/../g), (byte) => Number.parseInt(byte, 16));
    if (!await crypto.subtle.verify("HMAC", key, mac, encoder.encode(`${timestamp}.${body}`))) {
      return new Response(null, { status: 401 });
    }
    const event = JSON.parse(body);
    if (event.type !== "price.drop" || event.alertId !== fixture.alert_id
      || event.id !== request.headers.get("X-GDA-Event-Id")) return new Response(null, { status: 422 });
    await env.DB.prepare("INSERT INTO alert_proof_receipts (event_id) VALUES (?)").bind(event.id).run();
    return new Response(null, { status: 204 });
  },
};
