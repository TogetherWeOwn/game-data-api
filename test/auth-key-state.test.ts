import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { AccountLimiter } from "../src/limiter";
import { admin, BASE, createAccount, migrate } from "./helpers";

const DATA_PATH = "/v1/prices/steam?region=us";

beforeAll(migrate);

interface Hold {
  ready: PromiseWithResolvers<void>;
  release: PromiseWithResolvers<void>;
}

function createWorkerInstance() {
  let holdNextKeyRead: Hold | undefined;

  const wrapStatement = (stmt: D1PreparedStatement, hold: Hold): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, prop) {
        if (prop === "bind") {
          return (...values: unknown[]) => wrapStatement(target.bind(...values), hold);
        }
        if (prop === "first") {
          return async (...args: unknown[]) => {
            const row = await (args.length > 0 ? target.first(args[0] as string) : target.first());
            hold.ready.resolve();
            await hold.release.promise;
            return row;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  const wrapDb = (db: D1Database | D1DatabaseSession): D1Database =>
    new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = (target as D1Database).prepare(sql);
            if (!sql.includes("FROM api_keys k") || !holdNextKeyRead) return stmt;
            const hold = holdNextKeyRead;
            holdNextKeyRead = undefined;
            return wrapStatement(stmt, hold);
          };
        }
        if (prop === "withSession") {
          return (constraint: string) => wrapDb((target as D1Database).withSession(constraint));
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;

  const peerDb = wrapDb(env.DB);
  const peerLimiter = new Proxy(env.LIMITER, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const peerEnv = { ...env, DB: peerDb, LIMITER: peerLimiter };

  const fetch = (path: string, init: RequestInit & { key?: string } = {}) => {
    const headers = new Headers(init.headers);
    if (init.key) headers.set("Authorization", `Bearer ${init.key}`);
    return worker.fetch(
      new Request(`${BASE}${path}`, { ...init, headers }),
      peerEnv,
      createExecutionContext(),
    );
  };

  const holdNextLookup = async (path: string, key: string) => {
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    holdNextKeyRead = { ready, release };
    const response = fetch(path, { key });
    const early = await Promise.race([ready.promise.then(() => undefined), response]);
    if (early) throw new Error(`Request returned ${early.status} before D1 key lookup`);
    return () => {
      release.resolve();
      return response;
    };
  };

  return { fetch, holdNextLookup };
}

async function setClock(accountId: string, time: number) {
  vi.setSystemTime(time);
  const stub = env.LIMITER.get(env.LIMITER.idFromName(accountId));
  await runInDurableObject(stub, (instance: AccountLimiter) => {
    instance.clock = () => time;
  });
}

async function warmPeerWithLease(
  peer: ReturnType<typeof createWorkerInstance>,
  accountId: string,
  key: string,
  start: number,
) {
  expect((await peer.fetch(DATA_PATH, { key })).status).toBe(200);
  for (const offset of [25_000, 25_001, 25_002, 25_003]) {
    await setClock(accountId, start + offset);
    expect((await peer.fetch(DATA_PATH, { key })).status).toBe(200);
  }
}

describe("KeyResolver key state ordering", () => {
  it("keeps a revoked key rejected when an older lookup finishes last", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.now();
      vi.setSystemTime(start);
      const { accountId, key, keyId } = await createAccount();
      await setClock(accountId, start);

      const peer = createWorkerInstance();
      await warmPeerWithLease(peer, accountId, key, start);

      await setClock(accountId, start + 30_000);
      const finishStale = await peer.holdNextLookup(DATA_PATH, key);

      await setClock(accountId, start + 30_001);
      const revoked = await admin(`/v1/admin/accounts/${accountId}/keys/${keyId}`, "DELETE");
      expect(revoked.status).toBe(200);

      await setClock(accountId, start + 30_002);
      const denied = await peer.fetch(DATA_PATH, { key });
      expect(denied.status).toBe(401);
      expect(await denied.json()).toMatchObject({ error: { code: "api_key_revoked" } });

      await setClock(accountId, start + 30_003);
      const staleResponse = await finishStale();

      await setClock(accountId, start + 30_004);
      const after = await peer.fetch(DATA_PATH, { key });
      expect(after.status).toBe(401);
      expect(await after.json()).toMatchObject({ error: { code: "api_key_revoked" } });
      expect(staleResponse.status).toBe(401);
      expect(await staleResponse.json()).toMatchObject({ error: { code: "api_key_revoked" } });

      await setClock(accountId, start + 60_005);
      const refreshed = await peer.fetch(DATA_PATH, { key });
      expect(refreshed.status).toBe(401);
      expect(await refreshed.json()).toMatchObject({ error: { code: "api_key_revoked" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a zero-grace rotated key rejected when an older lookup finishes last", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.now();
      vi.setSystemTime(start);
      const { accountId, key, keyId } = await createAccount();
      await setClock(accountId, start);

      const peer = createWorkerInstance();
      await warmPeerWithLease(peer, accountId, key, start);

      await setClock(accountId, start + 30_000);
      const finishStale = await peer.holdNextLookup(DATA_PATH, key);

      await setClock(accountId, start + 30_001);
      const rotated = await worker.fetch(
        new Request(`${BASE}/v1/keys/${keyId}/rotate`, {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ graceSeconds: 0 }),
        }),
        env,
        createExecutionContext(),
      );
      expect(rotated.status).toBe(201);

      await setClock(accountId, start + 30_002);
      const denied = await peer.fetch(DATA_PATH, { key });
      expect(denied.status).toBe(401);
      expect(await denied.json()).toMatchObject({ error: { code: "api_key_expired" } });

      await setClock(accountId, start + 30_003);
      const staleResponse = await finishStale();

      await setClock(accountId, start + 30_004);
      const after = await peer.fetch(DATA_PATH, { key });
      expect(after.status).toBe(401);
      expect(await after.json()).toMatchObject({ error: { code: "api_key_expired" } });
      expect(staleResponse.status).toBe(401);
      expect(await staleResponse.json()).toMatchObject({ error: { code: "api_key_expired" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a shortened predecessor expiry when an older lookup finishes last", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.now();
      vi.setSystemTime(start);
      const { accountId, key, keyId } = await createAccount();
      await setClock(accountId, start);

      const rotated = await worker.fetch(
        new Request(`${BASE}/v1/keys/${keyId}/rotate`, {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ graceSeconds: 3600 }),
        }),
        env,
        createExecutionContext(),
      );
      expect(rotated.status).toBe(201);
      const replacement = ((await rotated.json()) as { key: { id: string } }).key.id;

      const peer = createWorkerInstance();
      await warmPeerWithLease(peer, accountId, key, start);

      await setClock(accountId, start + 30_000);
      const finishStale = await peer.holdNextLookup(DATA_PATH, key);

      await setClock(accountId, start + 30_001);
      const revoked = await admin(`/v1/admin/accounts/${accountId}/keys/${replacement}`, "DELETE");
      expect(revoked.status).toBe(200);

      await setClock(accountId, start + 30_002);
      const denied = await peer.fetch(DATA_PATH, { key });
      expect(denied.status).toBe(401);
      expect(await denied.json()).toMatchObject({ error: { code: "api_key_expired" } });

      await setClock(accountId, start + 30_003);
      const staleResponse = await finishStale();

      await setClock(accountId, start + 30_004);
      const after = await peer.fetch(DATA_PATH, { key });
      expect(after.status).toBe(401);
      expect(await after.json()).toMatchObject({ error: { code: "api_key_expired" } });
      expect(staleResponse.status).toBe(401);
      expect(await staleResponse.json()).toMatchObject({ error: { code: "api_key_expired" } });
    } finally {
      vi.useRealTimers();
    }
  });
});
