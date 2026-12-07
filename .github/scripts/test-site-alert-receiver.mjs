import receiver from "./price-drop-receiver.mjs";

// Only the isolated proof returns a failure after committing the receipt.
export default {
  async fetch(request, env) {
    const copy = request.method === "POST" ? request.clone() : null;
    const response = await receiver.fetch(request, env);
    if (!copy) return response;
    if (response.status !== 204) {
      void copy.body?.cancel().catch(() => {});
      return response;
    }
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", await copy.arrayBuffer()));
    const hex = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
    const attempt = await env.DB.prepare(
      "INSERT INTO alert_proof_attempts (event_id, body_sha256) VALUES (?, ?) RETURNING sequence",
    )
      .bind(copy.headers.get("X-GDA-Event-Id"), hex)
      .first("sequence");
    return attempt === 1 ? new Response(null, { status: 503 }) : response;
  },
};
