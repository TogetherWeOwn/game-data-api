export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    const verification =
      request.method === "GET" && path.startsWith("/.well-known/gda-news-webhooks/");
    const delivery = request.method === "POST" && path.startsWith("/news/");
    if (!verification && !delivery) return new Response(null, { status: 404 });
    const fixture = verification
      ? await env.DB.prepare("SELECT id, challenge FROM news_proof_receivers WHERE id = ?")
          .bind(path.split("/").pop())
          .first()
      : await env.DB.prepare("SELECT id, secret, status FROM news_proof_receivers WHERE path = ?")
          .bind(path)
          .first();
    if (!fixture) return new Response(null, { status: 404 });
    if (verification) {
      return new Response(null, {
        status: 204,
        headers: { "X-GDA-Webhook-Challenge": fixture.challenge },
      });
    }

    const timestamp = request.headers.get("X-GDA-Timestamp") ?? "";
    const signature = request.headers.get("X-GDA-Signature") ?? "";
    if (
      !/^\d{10}$/.test(timestamp) ||
      Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
      !/^v1=[a-f0-9]{64}$/.test(signature)
    )
      return new Response(null, { status: 401 });
    const text = await request.text();
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(fixture.secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const bytes = Uint8Array.from(signature.slice(3).match(/../g), (byte) =>
      Number.parseInt(byte, 16),
    );
    if (!(await crypto.subtle.verify("HMAC", key, bytes, encoder.encode(timestamp + "." + text)))) {
      return new Response(null, { status: 401 });
    }
    const event = JSON.parse(text);
    if (
      event.type !== "game.news.published" ||
      event.subscriptionId !== fixture.id ||
      event.id !== request.headers.get("X-GDA-Event-Id")
    )
      return new Response(null, { status: 422 });
    await env.DB.prepare(
      "INSERT INTO news_proof_receipts (event_id, timestamp, payload) VALUES (?, ?, ?)",
    )
      .bind(event.id, timestamp, text)
      .run();
    return new Response(null, { status: fixture.status });
  },
};
