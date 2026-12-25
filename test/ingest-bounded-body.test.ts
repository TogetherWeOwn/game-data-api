import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { handleIngest, signIngest } from "../src/ingest";

const MIB = 1024 * 1024;
const now = Date.parse("2026-12-02T12:00:00Z");
const target = {
  ...env,
  INGEST_KEY_EPIC: "test-collector-key",
  INGEST_TICKET_SECRET: "test-ticket-secret",
};
const forged = "0".repeat(64);

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** An upload of `size` bytes that, with `hold`, stops before its end until the promise settles. */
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

function send(body: BodyInit, headers: Record<string, string> = {}, at = now) {
  const request = new Request("https://game-data-api.test/v1/ingest/epic", {
    method: "POST",
    headers: { "X-GDA-Timestamp": String(at), "X-GDA-Signature": forged, ...headers },
    body,
  });
  return handleIngest(request, target as typeof env, "epic", now);
}

async function sendDue(at: number) {
  const body = JSON.stringify({ type: "due" });
  const signature = await signIngest("test-collector-key", at, "epic", body);
  return send(body, { "X-GDA-Signature": signature }, at);
}

describe("ingest body before its signature is checked", () => {
  it("refuses a declared oversized body without reading it", async () => {
    const { sent, body } = upload(13 * MIB);
    const response = await send(body, { "Content-Length": String(13 * MIB) });
    expect(response.status).toBe(413);
    expect(sent.bytes).toBe(0);
  });

  it("stops reading an undeclared body at the limit", async () => {
    const { sent, body } = upload(20 * MIB);
    expect((await send(body)).status).toBe(413);
    expect(sent.bytes).toBeLessThanOrEqual(13 * MIB);
  });

  it("never decodes or copies a body whose signature is wrong", async () => {
    const decode = vi.spyOn(TextDecoder.prototype, "decode");
    const encode = vi.spyOn(TextEncoder.prototype, "encode");
    const { body } = upload(4 * MIB);
    expect((await send(body)).status).toBe(401);
    expect(decode.mock.calls.filter(([bytes]) => (bytes?.byteLength ?? 0) > 1024).length).toBe(0);
    expect(encode.mock.calls.filter(([text]) => (text?.length ?? 0) > 1024).length).toBe(0);
  });

  it("holds a bounded total of unsigned bodies, and frees it when they end", async () => {
    let finish = () => {};
    const hold = new Promise<void>((resolve) => (finish = resolve));
    const uploads = Array.from({ length: 12 }, () => upload(10 * MIB, hold));
    const responses = uploads.map(({ body }) => send(body));
    await scheduler.wait(1_000);
    const answered = uploads.filter(({ sent }) => sent.bytes < 10 * MIB).length;
    finish();
    const statuses = (await Promise.all(responses)).map(({ status }) => status);
    expect(new Set(statuses)).toEqual(new Set([401, 429]));
    expect(answered).toBeGreaterThan(0);
    const held = uploads
      .filter((_, index) => statuses[index] === 401)
      .reduce((sum, { sent }) => sum + sent.bytes, 0);
    expect(held).toBeLessThanOrEqual(32 * MIB);
    expect((await sendDue(now + 1)).status).toBe(200);
  });

  it("stops counting an upload whose request was dropped without running its cleanup", async () => {
    // Nothing resumes these: the bodies never end and the timer behind their 60 s limit never fires,
    // as when workerd drops the request of a connection that was reset.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now });
    const dropped = Array.from({ length: 3 }, () => upload(8 * MIB, new Promise(() => {})));
    dropped.forEach(({ body }) => void send(body));
    await scheduler.wait(500);
    const next = async () => (await send(upload(8 * MIB).body)).status;
    expect(await next()).toBe(429);
    vi.setSystemTime(now + 60_000);
    expect(await next()).toBe(429);
    vi.setSystemTime(now + 66_000);
    expect(await next()).toBe(401);
  });

  it("gives up on an upload that stalls", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let answered: number | undefined;
    const pending = send(upload(MIB, new Promise(() => {})).body).then(({ status }) => {
      answered = status;
    });
    await scheduler.wait(50);
    await vi.advanceTimersByTimeAsync(61_000);
    await Promise.race([pending, scheduler.wait(500)]);
    expect(answered).toBe(408);
  });
});
