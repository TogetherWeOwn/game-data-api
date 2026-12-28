import { createHash, createHmac } from "node:crypto";

/**
 * The headers of one signed ingest request; handleIngest in src/ingest.ts checks them. Signing the
 * host keeps a request made for staging from passing on production when both use the same key.
 */
export function signedHeaders(key, url, store, timestamp, body) {
  const digest = createHash("sha256").update(body).digest("hex");
  const signed = ["gda-ingest-v2", url.host, timestamp, store, digest].join("\n");
  return {
    "content-type": "application/json",
    "x-gda-timestamp": String(timestamp),
    "x-gda-content-sha256": digest,
    "x-gda-signature": createHmac("sha256", key).update(signed).digest("hex"),
  };
}
