import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { handleIngest, signIngest } from "../src/ingest";

const MIB = 1024 * 1024;
const now = Date.parse("2026-12-02T12:00:00Z");
const key = "test-collector-key";
const staging = "staging.test";
const production = "production.test";
const target = { ...env, INGEST_KEY_EPIC: key, INGEST_TICKET_SECRET: "test-ticket-secret" };
const due = JSON.stringify({ type: "due" });

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

afterEach(() => vi.restoreAllMocks());

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** The same headers as scripts/ingest-signature.mjs, which its own test holds to this vector. */
async function signedHeaders(host: string, body: string, at: number, secret = key) {
  const encoder = new TextEncoder();
  const digest = hex(await crypto.subtle.digest("SHA-256", encoder.encode(body)));
  const hmac = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signed = ["gda-ingest-v2", host, at, "epic", digest].join("\n");
  return {
    "X-GDA-Timestamp": String(at),
    "X-GDA-Content-SHA256": digest,
    "X-GDA-Signature": hex(await crypto.subtle.sign("HMAC", hmac, encoder.encode(signed))),
  };
}

function send(host: string, body: BodyInit, headers: Record<string, string>) {
  const request = new Request(`https://${host}/v1/ingest/epic`, { method: "POST", headers, body });
  return handleIngest(request, target as typeof env, "epic", now);
}

/** A body that counts what is read of it and, with `hold`, does not end until that settles. */
function upload(size: number, hold?: Promise<unknown>) {
  const sent = { bytes: 0 };
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (sent.bytes < size) {
          const chunk = new Uint8Array(Math.min(MIB, size - sent.bytes)).fill(0x20);
          sent.bytes += chunk.byteLength;
          controller.enqueue(chunk);
          return;
        }
        await hold;
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  return { sent, body };
}

describe("ingest signature bound to its host", () => {
  it("matches the collectors' signature", async () => {
    expect(await signedHeaders(staging, due, now)).toEqual({
      "X-GDA-Timestamp": "1796212800000",
      "X-GDA-Content-SHA256": "a24d4939f39e6d07d4bee658ec669f25604bbc8d787e4de81ae947f0a89cd8b3",
      "X-GDA-Signature": "636121e3606e94a566d2ae1c0f60d2ae1673ca94f8ecc31aa7e67fa024f1f7fc",
    });
  });

  it("accepts a request on the host it was signed for only", async () => {
    const headers = await signedHeaders(staging, due, now + 1);
    expect((await send(production, due, headers)).status).toBe(401);
    expect((await send(staging, due, headers)).status).toBe(200);
  });

  it("refuses a body other than the signed one", async () => {
    const headers = await signedHeaders(staging, due, now + 2);
    expect((await send(staging, `${due} `, headers)).status).toBe(401);
  });

  it("refuses a wrong signature without reading the body", async () => {
    const headers = await signedHeaders(staging, due, now + 3, "another-key");
    const { sent, body } = upload(4 * MIB);
    expect((await send(staging, body, headers)).status).toBe(401);
    expect(sent.bytes).toBe(0);
  });

  it("serves a signed request while unsigned uploads fill their share of memory", async () => {
    let finish = () => {};
    const hold = new Promise<void>((resolve) => (finish = resolve));
    const forged = { "X-GDA-Timestamp": String(now), "X-GDA-Signature": "0".repeat(64) };
    const uploads = Array.from({ length: 12 }, () =>
      send(staging, upload(10 * MIB, hold).body, forged),
    );
    await scheduler.wait(500);
    const headers = await signedHeaders(staging, " ".repeat(9 * MIB), now + 4);
    // Valid and read in full, then refused as JSON.
    expect((await send(staging, " ".repeat(9 * MIB), headers)).status).toBe(400);
    finish();
    await Promise.all(uploads);
  });

  it("still accepts the signature of collectors already running, and logs each run", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const headers = {
      "X-GDA-Timestamp": String(now + 5),
      "X-GDA-Signature": await signIngest(key, now + 5, "epic", due),
    };
    expect((await send(staging, due, headers)).status).toBe(200);
    expect(log).toHaveBeenCalledWith({ event: "ingest_legacy_signature", store: "epic" });
  });
});
