import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { BASE, createAccount, migrate } from "./helpers";

const prices = "/v1/prices/steam?region=us";
const start = Date.UTC(2026, 11, 15, 12, 0, 5);

beforeAll(migrate);

async function retryAfterRotation(elapsed) {
  const { accountId, keyId, key } = await createAccount({ monthlyQuota: 1 });
  const stub = env.LIMITER.get(env.LIMITER.idFromName(accountId));
  const reserved = Promise.withResolvers();
  const release = Promise.withResolvers();
  vi.useFakeTimers({ now: start, toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    await runInDurableObject(stub, (limiter) => {
      limiter.clock = () => Date.now();
    });
    // Hold only the reply. The limiter has already reserved the account's last request.
    const acquire = vi
      .fn((request) => stub.acquire(request))
      .mockImplementationOnce(async (request) => {
        const grant = await stub.acquire(request);
        reserved.resolve();
        await release.promise;
        return grant;
      });
    const bindings = {
      ...env,
      LIMITER: {
        idFromName: (name) => env.LIMITER.idFromName(name),
        get: () => ({
          acquire,
          endKeyAt: (...args) => stub.endKeyAt(...args),
          returnUnits: (...args) => stub.returnUnits(...args),
          usage: (...args) => stub.usage(...args),
        }),
      },
    };

    const send = (path, init = {}, ctx = createExecutionContext()) =>
      worker.fetch(
        new Request(BASE + path, { ...init, headers: { Authorization: `Bearer ${key}` } }),
        bindings,
        ctx,
      );
    const expectQuota = async (reserved, remaining) => {
      const usage = await send("/v1/usage");
      expect(usage.status).toBe(200);
      expect(await usage.json()).toMatchObject({ quota: { used: 0, reserved, remaining } });
    };

    const ctx = createExecutionContext();
    const first = send(prices, {}, ctx);
    await Promise.race([
      reserved.promise,
      first.then((res) => {
        throw new Error(`First request ended before rotation: ${res.status}`);
      }),
    ]);
    const rotation = await send(`/v1/keys/${keyId}/rotate`, {
      method: "POST",
      body: JSON.stringify({ graceSeconds: 60 }),
    });
    expect(rotation.status).toBe(201);
    await expectQuota(1, 0);
    const concurrent = await send(prices);
    expect(concurrent.status).toBe(429);
    expect(await concurrent.json()).toMatchObject({ error: { code: "quota_exceeded" } });

    release.resolve();
    expect((await first).status).toBe(429);
    await waitOnExecutionContext(ctx);
    vi.advanceTimersByTime(elapsed);
    await expectQuota(0, 1);

    const retry = await send(prices);
    if (retry.status !== 200) {
      expect(retry.status).toBe(429);
      expect(await retry.json()).toMatchObject({ error: { code: "quota_exceeded" } });
    }
    return retry.status;
  } finally {
    release.resolve();
    vi.useRealTimers();
  }
}

it("accepts the old key during grace at the ten-second lease boundary", async () => {
  expect(await retryAfterRotation(10_000)).toBe(200);
});

describe("one millisecond before lease expiry", () => {
  // Keep setup errors and unrelated HTTP failures outside the expected failure.
  let status;
  beforeAll(async () => {
    status = await retryAfterRotation(9_999);
  });

  it("bug 78d9dab9: the old key can use returned quota during rotation grace", () => {
    expect(status).toBe(200);
  });
});

it("bug 78d9dab9: the old key can use quota returned while another denial is on its way", async () => {
  const { accountId, keyId, key } = await createAccount({ monthlyQuota: 1 });
  const stub = env.LIMITER.get(env.LIMITER.idFromName(accountId));
  const gates = () => [Promise.withResolvers(), Promise.withResolvers()];
  const [granted, sendGrant] = gates();
  const [denied, sendDenial] = gates();
  const [returning, sendReturn] = gates();
  vi.useFakeTimers({ now: start, toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    await runInDurableObject(stub, (limiter) => {
      limiter.clock = () => Date.now();
    });
    const hold = (reached, release) => async (request) => {
      const grant = await stub.acquire(request);
      reached.resolve();
      await release.promise;
      return grant;
    };
    const acquire = vi
      .fn((request) => stub.acquire(request))
      .mockImplementationOnce(hold(granted, sendGrant))
      .mockImplementationOnce(hold(denied, sendDenial));
    const returnUnits = async (...args) => {
      returning.resolve();
      await sendReturn.promise;
      return stub.returnUnits(...args);
    };
    const bindings = {
      ...env,
      LIMITER: {
        idFromName: (name) => env.LIMITER.idFromName(name),
        get: () => ({
          acquire,
          endKeyAt: (...args) => stub.endKeyAt(...args),
          returnUnits,
          usage: (...args) => stub.usage(...args),
        }),
      },
    };
    const send = (path, init = {}, ctx = createExecutionContext()) =>
      worker.fetch(
        new Request(BASE + path, { ...init, headers: { Authorization: `Bearer ${key}` } }),
        bindings,
        ctx,
      );

    const ctx = createExecutionContext();
    const first = send(prices, {}, ctx);
    await granted.promise;
    const rotation = await send(`/v1/keys/${keyId}/rotate`, {
      method: "POST",
      body: JSON.stringify({ graceSeconds: 60 }),
    });
    expect(rotation.status).toBe(201);
    const concurrent = send(prices);
    await denied.promise;
    sendGrant.resolve();
    await returning.promise;
    sendDenial.resolve();
    expect([(await first).status, (await concurrent).status]).toEqual([429, 429]);
    sendReturn.resolve();
    await waitOnExecutionContext(ctx);

    expect(await (await send("/v1/usage")).json()).toMatchObject({
      quota: { used: 0, reserved: 0, remaining: 1 },
    });
    expect((await send(prices)).status).toBe(200);
    expect((await send(prices)).status).toBe(429);
  } finally {
    for (const gate of [sendGrant, sendDenial, sendReturn]) gate.resolve();
    vi.useRealTimers();
  }
});
