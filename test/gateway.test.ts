import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { HttpError } from "../src/http";
import worker, { router } from "../src/index";
import { formatKey, issueKey, parseKey } from "../src/keys";
import { LEASE_TTL_MS, type AccountLimiter } from "../src/limiter";
import { openApiDocument } from "../src/openapi";
import { denyError } from "../src/routes";
import { admin, BASE, call, createAccount, migrate } from "./helpers";

const DATA_PATH = "/v1/prices/steam?region=us";

beforeAll(migrate);

interface DataPoint {
  indexes?: string[];
  blobs?: string[];
  doubles?: number[];
}

function instrumentedEnv(beforePrepare?: (sql: string) => void) {
  const statements: string[] = [];
  const points: DataPoint[] = [];
  const sessions: { constraint: string; statements: string[] }[] = [];
  const wrap = (db: D1Database | D1DatabaseSession, sessionStatements?: string[]): D1Database =>
    new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            statements.push(sql);
            sessionStatements?.push(sql);
            beforePrepare?.(sql);
            return (target as D1Database).prepare(sql);
          };
        }
        if (prop === "withSession") {
          return (constraint: string) => {
            const session = { constraint, statements: [] as string[] };
            sessions.push(session);
            return wrap((target as D1Database).withSession(constraint), session.statements);
          };
        }
        if (prop === "batch") return (target as D1Database).batch.bind(target);
        return Reflect.get(target, prop, receiver);
      },
    }) as D1Database;
  const instrumented = {
    ...env,
    DB: wrap(env.DB),
    METERING: {
      writeDataPoint: (point: DataPoint) => points.push(point),
    } as AnalyticsEngineDataset,
  };
  const fetch = (path: string, init: RequestInit & { key?: string } = {}) => {
    const headers = new Headers(init.headers);
    if (init.key) headers.set("Authorization", `Bearer ${init.key}`);
    return worker.fetch(
      new Request(`${BASE}${path}`, { ...init, headers }),
      instrumented,
      createExecutionContext(),
    );
  };
  return { statements, points, sessions, fetch, env: instrumented };
}

async function errorCode(response: Response): Promise<string> {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

describe("request IDs", () => {
  const ray = "1234567890abcdef-DFW";

  it("uses the edge Ray ID on public, authenticated and asset responses", async () => {
    const { key } = await createAccount();
    for (const [path, status] of [
      ["/v1/health", 200],
      ["/v1/account", 200],
      ["/assets/site.css", 200],
    ] as const) {
      const response = await call(path, { key, headers: { "CF-Ray": ray } });
      expect(response.status).toBe(status);
      expect(response.headers.get("X-Request-Id")).toBe(ray);
    }
  });

  it("uses the same ID in early, public-handler and keyed-handler JSON errors", async () => {
    const { key } = await createAccount();
    for (const [path, method, status] of [
      ["/v1/missing", "GET", 404],
      ["/v1/ingest/missing", "POST", 404],
      ["/v1/prices/steam?region=invalid", "GET", 400],
    ] as const) {
      const response = await call(path, { method, key, headers: { "CF-Ray": ray } });
      expect(response.status).toBe(status);
      expect(response.headers.get("X-Request-Id")).toBe(ray);
      expect(await response.json()).toMatchObject({ error: { referenceId: ray } });
    }
  });

  it("generates distinct IDs when the Ray header is missing or malformed", async () => {
    const missing = await call("/v1/account");
    const invalid = await call("/v1/account", {
      headers: { "CF-Ray": "<b>invalid</b>", "X-Request-Id": "client-id" },
    });
    const ids = [];
    for (const response of [missing, invalid]) {
      const id = response.headers.get("X-Request-Id");
      expect(id).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
      expect(await response.json()).toMatchObject({ error: { referenceId: id } });
      ids.push(id);
    }
    expect(new Set(ids).size).toBe(2);
  });
});

describe("authentication", () => {
  it("401 missing_api_key with WWW-Authenticate when no key is sent", async () => {
    const response = await call("/v1/account");
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe('Bearer realm="game-data-api"');
    expect(((await response.clone().json()) as { error: { help?: string } }).error.help).toBe(
      `${BASE}/docs#authentication`,
    );
    expect(await errorCode(response)).toBe("missing_api_key");
  });

  it("401 invalid_api_key for malformed Authorization headers and bad checksums, without a D1 read", async () => {
    const probe = instrumentedEnv();
    const account = await createAccount();
    const tampered = account.key.slice(0, -1) + (account.key.endsWith("a") ? "b" : "a");
    for (const headers of [
      { Authorization: "Basic abc" },
      { Authorization: "Bearer" },
      { Authorization: `Bearer ${tampered}` },
      { "X-API-Key": "nope" },
    ] as Record<string, string>[]) {
      const response = await probe.fetch("/v1/account", { headers });
      expect(response.status).toBe(401);
      expect(await errorCode(response)).toBe("invalid_api_key");
    }
    expect(probe.statements).toEqual([]);
  });

  it("accepts the key in X-API-Key", async () => {
    const account = await createAccount();
    const response = await call("/v1/account", { headers: { "X-API-Key": account.key } });
    expect(response.status).toBe(200);
  });

  it("401 wrong_environment_key for a live key on a test environment", async () => {
    const live = await issueKey("live");
    const response = await call("/v1/account", { key: live.plaintext });
    expect(response.status).toBe(401);
    expect(((await response.clone().json()) as { error: { help?: string } }).error.help).toBe(
      `${BASE}/docs#authentication`,
    );
    expect(await errorCode(response)).toBe("wrong_environment_key");
  });

  it("401 invalid_api_key for a well-formed unknown key and for a wrong secret on a real key id", async () => {
    const unknown = await issueKey("test");
    expect(await errorCode(await call("/v1/account", { key: unknown.plaintext }))).toBe(
      "invalid_api_key",
    );

    const account = await createAccount();
    const forged = formatKey("test", account.keyId, "A".repeat(32));
    expect(parseKey(forged).ok).toBe(true);
    const response = await call("/v1/account", { key: forged });
    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe("invalid_api_key");
  });

  it("does not leak the key or its hash in responses", async () => {
    const account = await createAccount();
    const text = await (await call("/v1/keys", { key: account.key })).text();
    expect(text).not.toContain(account.key);
    expect(text).not.toMatch(/[0-9a-f]{64}/);
  });

  it("403 account_suspended and back to 200 when reactivated", async () => {
    const account = await createAccount();
    expect(
      (await admin(`/v1/admin/accounts/${account.accountId}`, "PATCH", { status: "suspended" }))
        .status,
    ).toBe(200);
    const { forgetKey } = await import("../src/routes");
    forgetKey(env, account.keyId);
    const response = await call("/v1/account", { key: account.key });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("account_suspended");
    await admin(`/v1/admin/accounts/${account.accountId}`, "PATCH", { status: "active" });
    forgetKey(env, account.keyId);
    expect((await call("/v1/account", { key: account.key })).status).toBe(200);
  });

  it("suspension reaches isolates that still cache the key through the limiter", async () => {
    const account = await createAccount();
    expect((await call(DATA_PATH, { key: account.key })).status).toBe(200);
    await env.LIMITER.get(env.LIMITER.idFromName(account.accountId)).configure({
      limits: { requestsPerMinute: 60, monthlyQuota: 10_000 },
      status: "suspended",
      revision: 99,
    });
    const { admissionFor } = await import("../src/routes");
    admissionFor(env).forget(account.keyId);
    const response = await call(DATA_PATH, { key: account.key });
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("account_suspended");
  });
});

describe("plan change in another isolate", () => {
  const keyReads = (statements: string[]) =>
    statements.filter((sql) => sql.includes("FROM api_keys k JOIN accounts a")).length;

  it("reloads a stale cached principal before denying on entitlement, bounded per key", async () => {
    const account = await createAccount();
    const lows = `/v1/games/${crypto.randomUUID()}/prices/lows`;
    const other = instrumentedEnv();
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const denied = await other.fetch(lows, { key: account.key });
      expect(denied.status).toBe(403);
      expect(await errorCode(denied)).toBe("entitlement_required");
      expect(keyReads(other.statements)).toBe(1);

      expect((await other.fetch(lows, { key: account.key })).status).toBe(403);
      expect(keyReads(other.statements)).toBe(1);

      expect(
        (await admin(`/v1/admin/accounts/${account.accountId}`, "PATCH", { plan: "starter" }))
          .status,
      ).toBe(200);
      expect((await other.fetch(lows, { key: account.key })).status).toBe(403);

      now += 1_500;
      const paid = await other.fetch(lows, { key: account.key });
      expect(paid.status).not.toBe(403);
      expect(keyReads(other.statements)).toBe(2);
      expect((await other.fetch(lows, { key: account.key })).status).not.toBe(403);
      expect(keyReads(other.statements)).toBe(2);
      expect(
        other.sessions.some(
          (session) =>
            session.constraint === "first-primary" &&
            session.statements.some((sql) => sql.includes("FROM api_keys k JOIN accounts a")),
        ),
      ).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it("reloads once per second for a key that stays on Free, and shares concurrent reloads", async () => {
    const account = await createAccount();
    const lows = `/v1/games/${crypto.randomUUID()}/prices/lows`;
    const other = instrumentedEnv();
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      expect((await other.fetch(lows, { key: account.key })).status).toBe(403);
      now += 1_500;
      const burst = await Promise.all(
        Array.from({ length: 5 }, () => other.fetch(lows, { key: account.key })),
      );
      expect(burst.map((response) => response.status)).toEqual([403, 403, 403, 403, 403]);
      expect(keyReads(other.statements)).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("applies a revocation found by the reload instead of serving the paid plan", async () => {
    const account = await createAccount();
    const lows = `/v1/games/${crypto.randomUUID()}/prices/lows`;
    const other = instrumentedEnv();
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      expect((await other.fetch(lows, { key: account.key })).status).toBe(403);
      await admin(`/v1/admin/accounts/${account.accountId}`, "PATCH", {
        plan: "starter",
        status: "suspended",
      });
      now += 1_500;
      const response = await other.fetch(lows, { key: account.key });
      expect(response.status).toBe(403);
      expect(await errorCode(response)).toBe("account_suspended");
    } finally {
      clock.mockRestore();
    }
  });
});

describe("D1 contention", () => {
  it.each([
    [
      "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.",
      503,
      "temporarily_unavailable",
    ],
    ["D1_ERROR: D1 DB is overloaded. Too many requests queued.", 503, "temporarily_unavailable"],
    [
      "D1_ERROR: D1 DB is overloaded. Requests queued for too long.",
      503,
      "temporarily_unavailable",
    ],
    ["D1_ERROR: database is locked: SQLITE_BUSY", 503, "temporarily_unavailable"],
    ["D1_ERROR: no such table: game_external_ids", 500, "internal_error"],
    ["Service is overloaded", 500, "internal_error"],
  ] as const)(
    "returns the right status for %s on an external lookup",
    async (message, status, code) => {
      const { key } = await createAccount();
      const probe = instrumentedEnv((sql) => {
        if (sql.includes("FROM game_external_ids")) throw new Error(message);
      });
      const response = await probe.fetch("/v1/games/external/steam/620", { key });
      expect(response.status).toBe(status);
      expect(response.headers.get("Retry-After")).toBe(status === 503 ? "5" : null);
      expect(await response.json()).toMatchObject({
        error: { code, referenceId: response.headers.get("X-Request-Id") },
      });
    },
  );
});

describe("key lifecycle", () => {
  it("creates, lists, rotates with grace and revokes keys; the secret is shown once", async () => {
    const account = await createAccount();
    const created = await call("/v1/keys", {
      key: account.key,
      method: "POST",
      body: JSON.stringify({ name: "ci" }),
    });
    expect(created.status).toBe(201);
    const { key } = (await created.json()) as {
      key: { id: string; secret: string; prefix: string; name: string };
    };
    expect(key.prefix).toBe(`gda_test_${key.id}`);
    expect(key.name).toBe("ci");
    expect((await call("/v1/account", { key: key.secret })).status).toBe(200);

    const list = (await (await call("/v1/keys", { key: account.key })).json()) as {
      data: Record<string, unknown>[];
    };
    expect(list.data.map((k) => k.id).sort()).toEqual([account.keyId, key.id].sort());
    expect(list.data.every((k) => !("secret" in k))).toBe(true);

    const rotated = await call(`/v1/keys/${key.id}/rotate`, {
      key: account.key,
      method: "POST",
      body: JSON.stringify({ graceSeconds: 3600 }),
    });
    expect(rotated.status).toBe(201);
    const rotation = (await rotated.json()) as {
      key: { secret: string; name: string };
      previousKey: { id: string; expiresAt: string };
    };
    expect(rotation.key.name).toBe("ci");
    expect(Date.parse(rotation.previousKey.expiresAt) - Date.now()).toBeGreaterThan(3_500_000);
    expect((await call("/v1/account", { key: key.secret })).status).toBe(200);
    expect((await call("/v1/account", { key: rotation.key.secret })).status).toBe(200);
    const again = await call(`/v1/keys/${key.id}/rotate`, { key: account.key, method: "POST" });
    expect(again.status).toBe(409);
    expect(await errorCode(again)).toBe("key_already_rotated");

    const revoked = await call(`/v1/keys/${key.id}`, { key: account.key, method: "DELETE" });
    expect(revoked.status).toBe(200);
    expect(((await revoked.json()) as { key: { status: string } }).key.status).toBe("revoked");
    const denied = await call("/v1/account", { key: key.secret });
    expect(denied.status).toBe(401);
    expect(await errorCode(denied)).toBe("api_key_revoked");
    expect((await call(`/v1/keys/${key.id}`, { key: account.key, method: "DELETE" })).status).toBe(
      409,
    );
  });

  it("rotation with zero grace revokes the old key at once", async () => {
    const account = await createAccount();
    const rotated = await call(`/v1/keys/${account.keyId}/rotate`, {
      key: account.key,
      method: "POST",
      body: JSON.stringify({ graceSeconds: 0 }),
    });
    expect(rotated.status).toBe(201);
    const { key } = (await rotated.json()) as { key: { secret: string } };
    expect(await errorCode(await call("/v1/account", { key: account.key }))).toBe(
      "api_key_expired",
    );
    expect((await call("/v1/account", { key: key.secret })).status).toBe(200);
  });

  it("an expired rotated key gets 401 api_key_expired", async () => {
    const account = await createAccount();
    const second = (await (
      await call("/v1/keys", { key: account.key, method: "POST" })
    ).json()) as { key: { id: string; secret: string } };
    await env.DB.prepare("UPDATE api_keys SET expires_at = ? WHERE id = ?")
      .bind(new Date(Date.now() - 1000).toISOString(), second.key.id)
      .run();
    const response = await call("/v1/account", { key: second.key.secret });
    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe("api_key_expired");
  });

  it("revocation reaches isolates that cached the key, through the limiter", async () => {
    const account = await createAccount();
    expect((await call(DATA_PATH, { key: account.key })).status).toBe(200);
    await env.LIMITER.get(env.LIMITER.idFromName(account.accountId)).endKeyAt(
      account.keyId,
      Date.now(),
      "key_revoked",
    );
    const { admissionFor } = await import("../src/routes");
    admissionFor(env).forget(account.keyId);
    const response = await call(DATA_PATH, { key: account.key });
    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe("api_key_revoked");
    expect(response.headers.get("WWW-Authenticate")).toContain("Bearer");
  });

  it("caps active keys per account, even for parallel creates", async () => {
    const account = await createAccount();
    const responses = await Promise.all(
      Array.from({ length: 15 }, () => call("/v1/keys", { key: account.key, method: "POST" })),
    );
    expect(responses.filter((r) => r.status === 201)).toHaveLength(9);
    const rejected = responses.filter((r) => r.status === 409);
    expect(rejected).toHaveLength(6);
    expect(await errorCode(rejected[0])).toBe("key_limit_reached");
  });

  it("validates key ids, bodies and grace", async () => {
    const account = await createAccount();
    expect(
      await errorCode(
        await call("/v1/keys/not-a-key/rotate", { key: account.key, method: "POST" }),
      ),
    ).toBe("key_not_found");
    const other = await createAccount();
    expect(
      await errorCode(
        await call(`/v1/keys/${other.keyId}`, { key: account.key, method: "DELETE" }),
      ),
    ).toBe("key_not_found");
    expect(
      await errorCode(
        await call(`/v1/keys/${account.keyId}/rotate`, {
          key: account.key,
          method: "POST",
          body: JSON.stringify({ graceSeconds: -1 }),
        }),
      ),
    ).toBe("invalid_request");
    expect(
      await errorCode(await call("/v1/keys", { key: account.key, method: "POST", body: "{" })),
    ).toBe("invalid_json");
    expect(
      await errorCode(await call("/v1/keys", { key: account.key, method: "POST", body: "[]" })),
    ).toBe("invalid_json");
    expect(
      await errorCode(
        await call("/v1/keys", {
          key: account.key,
          method: "POST",
          body: JSON.stringify({ name: 5 }),
        }),
      ),
    ).toBe("invalid_request");
    const huge = await call("/v1/keys", {
      key: account.key,
      method: "POST",
      body: JSON.stringify({ name: "x".repeat(20_000) }),
    });
    expect(huge.status).toBe(413);
    const multibyte = "é".repeat(9_000);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ name: multibyte })));
        controller.close();
      },
    });
    const streamed = await call("/v1/keys", {
      key: account.key,
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(streamed.status).toBe(413);
  });
});

describe("management checks fresh credentials", () => {
  it("a key revoked elsewhere cannot read account details or manage keys, even with a warm cache", async () => {
    const account = await createAccount();
    const other = (await (await call("/v1/keys", { key: account.key, method: "POST" })).json()) as {
      key: { id: string };
    };
    expect((await call("/v1/account", { key: account.key })).status).toBe(200);
    await env.DB.prepare("UPDATE api_keys SET status = 'revoked' WHERE id = ?")
      .bind(account.keyId)
      .run();
    for (const [path, method] of [
      ["/v1/account", "GET"],
      ["/v1/keys", "GET"],
      ["/v1/keys", "POST"],
      [`/v1/keys/${other.key.id}/rotate`, "POST"],
      [`/v1/keys/${other.key.id}`, "DELETE"],
    ] as const) {
      const response = await call(path, { key: account.key, method });
      expect(response.status).toBe(401);
      expect(await errorCode(response)).toBe("api_key_revoked");
    }
    const keys = await env.DB.prepare(
      "SELECT count(*) AS n FROM api_keys WHERE account_id = ? AND status = 'active'",
    )
      .bind(account.accountId)
      .first("n");
    expect(keys).toBe(1);
  });

  it("a suspended account cannot read account details or mint keys from a warm cache", async () => {
    const account = await createAccount();
    expect((await call("/v1/account", { key: account.key })).status).toBe(200);
    await env.DB.prepare("UPDATE accounts SET status = 'suspended' WHERE id = ?")
      .bind(account.accountId)
      .run();
    expect((await call("/v1/account", { key: account.key })).status).toBe(401);
    expect((await call("/v1/keys", { key: account.key })).status).toBe(401);
    expect(await errorCode(await call("/v1/keys", { key: account.key, method: "POST" }))).toBe(
      "api_key_revoked",
    );
  });

  it("usage refuses keys revoked or accounts suspended elsewhere, with a warm cache", async () => {
    const account = await createAccount();
    expect((await call("/v1/usage", { key: account.key })).status).toBe(200);
    const stub = env.LIMITER.get(env.LIMITER.idFromName(account.accountId));
    await stub.endKeyAt(account.keyId, Date.now(), "key_revoked");
    const revoked = await call("/v1/usage", { key: account.key });
    expect(revoked.status).toBe(401);
    expect(await errorCode(revoked)).toBe("api_key_revoked");

    const second = await createAccount();
    expect((await call("/v1/usage", { key: second.key })).status).toBe(200);
    await env.LIMITER.get(env.LIMITER.idFromName(second.accountId)).configure({
      limits: { requestsPerMinute: 60, monthlyQuota: 10_000 },
      status: "suspended",
      revision: 50,
    });
    expect(await errorCode(await call("/v1/usage", { key: second.key }))).toBe("account_suspended");

    const third = await createAccount();
    expect((await call("/v1/usage", { key: third.key })).status).toBe(200);
    await env.LIMITER.get(env.LIMITER.idFromName(third.accountId)).endKeyAt(
      third.keyId,
      Date.now() - 1,
      "key_expired",
    );
    expect(await errorCode(await call("/v1/usage", { key: third.key }))).toBe("api_key_expired");
  });

  it("rotation sends the grace deadline to the limiter, which enforces it for cached keys", async () => {
    const account = await createAccount();
    const rotated = await call(`/v1/keys/${account.keyId}/rotate`, {
      key: account.key,
      method: "POST",
      body: JSON.stringify({ graceSeconds: 60 }),
    });
    const { previousKey } = (await rotated.json()) as { previousKey: { expiresAt: string } };
    const stub = env.LIMITER.get(env.LIMITER.idFromName(account.accountId));
    const end = await runInDurableObject(stub, async (_i: AccountLimiter, durable) =>
      durable.storage.get(`k:${account.keyId}`),
    );
    expect(end).toEqual({ at: Date.parse(previousKey.expiresAt), code: "key_expired" });
  });

  it("a key can be rotated only after its predecessor's grace ends; rotation does not grow the cap", async () => {
    const account = await createAccount();
    const first = (await (
      await call(`/v1/keys/${account.keyId}/rotate`, {
        key: account.key,
        method: "POST",
        body: JSON.stringify({ graceSeconds: 3600 }),
      })
    ).json()) as { key: { id: string; secret: string } };
    const blocked = await call(`/v1/keys/${first.key.id}/rotate`, {
      key: first.key.secret,
      method: "POST",
    });
    expect(blocked.status).toBe(409);
    expect(await errorCode(blocked)).toBe("predecessor_in_grace");
    for (let i = 0; i < 9; i++)
      expect((await call("/v1/keys", { key: first.key.secret, method: "POST" })).status).toBe(201);
    expect(await errorCode(await call("/v1/keys", { key: first.key.secret, method: "POST" }))).toBe(
      "key_limit_reached",
    );
    await env.DB.prepare("UPDATE api_keys SET expires_at = ? WHERE id = ?")
      .bind(new Date(Date.now() - 1).toISOString(), account.keyId)
      .run();
    expect(
      (await call(`/v1/keys/${first.key.id}/rotate`, { key: first.key.secret, method: "POST" }))
        .status,
    ).toBe(201);
  });

  it("revoking a rotation successor also ends its predecessor's grace, so the cap holds", async () => {
    const account = await createAccount();
    const rotated = (await (
      await call(`/v1/keys/${account.keyId}/rotate`, {
        key: account.key,
        method: "POST",
        body: JSON.stringify({ graceSeconds: 3600 }),
      })
    ).json()) as { key: { id: string; secret: string } };
    const spare = (await (await call("/v1/keys", { key: account.key, method: "POST" })).json()) as {
      key: { secret: string };
    };
    expect(
      (await call(`/v1/keys/${rotated.key.id}`, { key: spare.key.secret, method: "DELETE" }))
        .status,
    ).toBe(200);
    const predecessor = await call("/v1/account", { key: account.key });
    expect(predecessor.status).toBe(401);
    expect(await errorCode(predecessor)).toBe("api_key_expired");
    const stub = env.LIMITER.get(env.LIMITER.idFromName(account.accountId));
    const end = await runInDurableObject(stub, async (_i: AccountLimiter, durable) =>
      durable.storage.get<{ code: string }>(`k:${account.keyId}`),
    );
    expect(end?.code).toBe("key_expired");
  });

  it("a predecessor in grace can revoke its successor; both end atomically", async () => {
    const account = await createAccount();
    const rotated = (await (
      await call(`/v1/keys/${account.keyId}/rotate`, {
        key: account.key,
        method: "POST",
        body: JSON.stringify({ graceSeconds: 3600 }),
      })
    ).json()) as { key: { id: string; secret: string } };
    const response = await call(`/v1/keys/${rotated.key.id}`, {
      key: account.key,
      method: "DELETE",
    });
    expect(response.status).toBe(200);
    const rows = await env.DB.prepare(
      "SELECT id, status, expires_at FROM api_keys WHERE account_id = ? ORDER BY id",
    )
      .bind(account.accountId)
      .all<{ id: string; status: string; expires_at: string | null }>();
    const byId = Object.fromEntries(rows.results.map((row) => [row.id, row]));
    expect(byId[rotated.key.id].status).toBe("revoked");
    expect(Date.parse(byId[account.keyId].expires_at as string)).toBeLessThanOrEqual(Date.now());
    expect(await errorCode(await call("/v1/account", { key: account.key }))).toBe(
      "api_key_expired",
    );
    expect(await errorCode(await call("/v1/account", { key: rotated.key.secret }))).toBe(
      "api_key_revoked",
    );
  });

  it("usage checks the key in D1 even when the limiter never heard of the revoke", async () => {
    const account = await createAccount();
    expect((await call("/v1/usage", { key: account.key })).status).toBe(200);
    await env.DB.prepare("UPDATE api_keys SET status = 'revoked' WHERE id = ?")
      .bind(account.keyId)
      .run();
    const response = await call("/v1/usage", { key: account.key });
    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe("api_key_revoked");
  });

  it("revoking an already revoked key is a 409 and an unknown key a 404", async () => {
    const account = await createAccount();
    const second = (await (
      await call("/v1/keys", { key: account.key, method: "POST" })
    ).json()) as { key: { id: string } };
    expect(
      (await call(`/v1/keys/${second.key.id}`, { key: account.key, method: "DELETE" })).status,
    ).toBe(200);
    expect(
      await errorCode(
        await call(`/v1/keys/${second.key.id}`, { key: account.key, method: "DELETE" }),
      ),
    ).toBe("key_revoked");
    expect(
      await errorCode(
        await call(`/v1/keys/${second.key.id}/rotate`, { key: account.key, method: "POST" }),
      ),
    ).toBe("key_revoked");
    expect(
      await errorCode(
        await call("/v1/keys/aaaaaaaaaaaaaaaa", { key: account.key, method: "DELETE" }),
      ),
    ).toBe("key_not_found");
    expect(
      await errorCode(
        await call("/v1/keys/aaaaaaaaaaaaaaaa/rotate", { key: account.key, method: "POST" }),
      ),
    ).toBe("key_not_found");
  });

  it("does not report or propagate a revoke when the update matches no rows", async () => {
    const account = await createAccount();
    const db = new Proxy(env.DB, {
      get(target, property) {
        if (property === "prepare") {
          return (sql: string) =>
            target.prepare(
              sql.includes("UPDATE api_keys SET") && sql.includes("RETURNING id")
                ? sql.replace("WHERE account_id = ?", "WHERE 0 AND account_id = ?")
                : sql,
            );
        }
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const response = await worker.fetch(
      new Request(`${BASE}/v1/keys/${account.keyId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${account.key}` },
      }),
      { ...env, DB: db },
      createExecutionContext(),
    );
    expect(response.status).toBe(409);
    expect(response.headers.get("Retry-After")).toBe("1");
    expect(await response.json()).toMatchObject({
      error: { code: "key_revoke_conflict", help: `${BASE}/docs#error-key_revoke_conflict` },
    });
    expect((await call("/v1/account", { key: account.key })).status).toBe(200);
  });
});

describe("unauthenticated lookup gate", () => {
  it("rate limits D1 lookups of unknown key ids per client IP, but not cached keys", async () => {
    const account = await createAccount();
    expect((await call("/v1/account", { key: account.key })).status).toBe(200);
    let allowed = 2;
    const gated = {
      ...env,
      AUTH_LIMITER: { limit: async () => ({ success: allowed-- > 0 }) } as RateLimit,
    };
    const send = (key: string) =>
      worker.fetch(
        new Request(`${BASE}/v1/account`, {
          headers: { Authorization: `Bearer ${key}`, "CF-Connecting-IP": "203.0.113.9" },
        }),
        gated,
        createExecutionContext(),
      );
    expect((await send((await issueKey("test")).plaintext)).status).toBe(401);
    expect((await send((await issueKey("test")).plaintext)).status).toBe(401);
    const blocked = await send((await issueKey("test")).plaintext);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toBe("10");
    expect(await errorCode(blocked)).toBe("too_many_auth_attempts");
    expect((await send(account.key)).status).toBe(200);
    const ungated = await worker.fetch(
      new Request(`${BASE}/v1/account`, {
        headers: { Authorization: `Bearer ${(await issueKey("test")).plaintext}` },
      }),
      { ...env, AUTH_LIMITER: undefined },
      createExecutionContext(),
    );
    expect(ungated.status).toBe(401);
  });

  it("logs one sampled auth_gate_denied line without any key, account or path, and answers as before", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 60_000);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const account = await createAccount();
      const gated = {
        ...env,
        AUTH_LIMITER: { limit: async () => ({ success: false }) } as RateLimit,
      };
      const unknown = await Promise.all([issueKey("test"), issueKey("test"), issueKey("test")]);
      const responses = [];
      for (const key of unknown) {
        responses.push(
          await worker.fetch(
            new Request(`${BASE}/v1/deals?secret_query=1`, {
              headers: {
                Authorization: `Bearer ${key.plaintext}`,
                "CF-Connecting-IP": "203.0.113.9",
              },
            }),
            gated,
            createExecutionContext(),
          ),
        );
      }
      for (const response of responses) {
        expect(response.status).toBe(429);
        expect(response.headers.get("Retry-After")).toBe("10");
        expect(await errorCode(response)).toBe("too_many_auth_attempts");
      }
      const lines = log.mock.calls
        .map(([line]) => line)
        .filter((line) => line?.event === "auth_gate_denied");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ route: "/v1/deals", ip_bucket: "203.0.113.0/24" });
      expect(lines[0].denials).toBeGreaterThanOrEqual(1);
      const text = JSON.stringify(lines);
      for (const secret of [
        ...unknown.flatMap((key) => [key.plaintext, key.id, key.hash]),
        account.key,
        account.accountId,
        account.keyId,
        "secret_query",
        "203.0.113.9",
        "Bearer",
      ]) {
        expect(text).not.toContain(secret);
      }
    } finally {
      log.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("rate limits and quotas", () => {
  it("points each plan at its next step when a limit is reached", () => {
    const quotaResetsAt = Date.UTC(2027, 0, 1);
    const open = { origin: BASE, emailSignIn: true, checkout: true };
    const closed = { origin: BASE, emailSignIn: false, checkout: false };
    const quota = { code: "quota_exceeded", retryAfterMs: 1000 };
    const free = { requestsPerMinute: 60, monthlyQuota: 10_000, quotaResetsAt };
    expect(denyError(quota, "free", free, open).help).toBe(`${BASE}/dashboard?plan=starter`);
    const freeRate = denyError({ code: "rate_limited", retryAfterMs: 1500 }, "free", free, open);
    expect(freeRate.message).toBe(
      "Rate limit reached: the Free plan allows 60 requests a minute per key. Retry after 2 seconds, or upgrade to Starter for 300 a minute.",
    );
    expect(freeRate.help).toBe(`${BASE}/dashboard?plan=starter`);
    expect(
      denyError({ code: "account_suspended", retryAfterMs: 0 }, "free", free, open),
    ).toMatchObject({ status: 403, code: "account_suspended", help: `${BASE}/contact` });
    const freeClosed = denyError(quota, "free", free, closed);
    expect(freeClosed.help).toBe(`${BASE}/contact`);
    expect(freeClosed.message).toContain("contact us to move to Starter");
    const starter = denyError(
      quota,
      "starter",
      { requestsPerMinute: 300, monthlyQuota: 250_000, quotaResetsAt },
      open,
    );
    expect(starter.help).toBe(`${BASE}/contact`);
    expect(starter.message).toContain("resets at 2027-01-01T00:00:00.000Z");
    expect(starter.message).toContain("contact us to move to Pro (2,000,000 requests a month)");
    const business = denyError(
      quota,
      "business",
      { requestsPerMinute: 3000, monthlyQuota: 10_000_000, quotaResetsAt },
      open,
    );
    expect(business).toMatchObject({
      status: 429,
      code: "quota_exceeded",
      help: `${BASE}/contact`,
    });
    expect(business.message).toContain("Contact us for a higher quota.");
    const proRate = denyError(
      { code: "rate_limited", retryAfterMs: 1500 },
      "pro",
      { requestsPerMinute: 1200, monthlyQuota: 2_000_000, quotaResetsAt },
      open,
    );
    expect(proRate.message).toContain("or contact us to move to Business for 3,000 a minute.");
    expect(proRate.help).toBe(`${BASE}/contact`);
    const stale = denyError(
      { code: "rate_limited", retryAfterMs: 1500 },
      "free",
      { requestsPerMinute: 300, monthlyQuota: 250_000, quotaResetsAt },
      open,
    );
    expect(stale.message).toBe(
      "Rate limit reached: this key allows 300 requests a minute per key. Retry after 2 seconds.",
    );
    expect(stale.help).toBe(`${BASE}/pricing`);
    const internal = denyError(
      { code: "rate_limited", retryAfterMs: 1500 },
      "internal",
      { requestsPerMinute: 3000, monthlyQuota: 10_000_000, quotaResetsAt },
      open,
    );
    expect(internal).toMatchObject({ status: 429, help: `${BASE}/docs#error-rate_limited` });
    expect(internal.message).toBe(
      "Rate limit reached: the Internal plan allows 3,000 requests a minute per key. Retry after 2 seconds.",
    );
    expect(denyError({ code: "key_revoked", retryAfterMs: 0 }, "free", free, open)).toMatchObject({
      status: 401,
      code: "api_key_revoked",
      help: `${BASE}/signup`,
    });
    const revokedStaging = denyError(
      { code: "key_revoked", retryAfterMs: 0 },
      "free",
      free,
      closed,
    );
    expect(revokedStaging.help).toBe(`${BASE}/contact`);
    expect(revokedStaging.message).not.toContain("sign in");
    const expired = denyError({ code: "key_expired", retryAfterMs: 0 }, "free", free, open);
    expect(expired).toMatchObject({ status: 401, code: "api_key_expired", help: `${BASE}/signup` });
    expect(expired.message).toContain(
      "Use the replacement key, or sign in again to get a new key.",
    );
  });

  it("returns 429 rate_limited with Retry-After and RateLimit headers", async () => {
    const account = await createAccount({ requestsPerMinute: 3 });
    const responses = [];
    for (let i = 0; i < 5; i++) responses.push(await call(DATA_PATH, { key: account.key }));
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 429, 429]);
    const first = responses[0];
    expect(first.headers.get("RateLimit-Limit")).toBe("3");
    expect(Number(first.headers.get("RateLimit-Reset"))).toBeLessThanOrEqual(60);
    expect(first.headers.get("Server-Timing")).toMatch(/^gateway;dur=\d+\.\d\d$/);
    const limited = responses[3];
    const { error } = (await limited.clone().json()) as {
      error: { message: string; help?: string };
    };
    expect(error.message).toMatch(
      /^Rate limit reached: this key allows 3 requests a minute per key\. Retry after \d+ seconds\.$/,
    );
    expect(error.help).toBe(`${BASE}/pricing`);
    expect(await errorCode(limited)).toBe("rate_limited");
    const retryAfter = Number(limited.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(limited.headers.get("X-Request-Id")).toMatch(/^[0-9a-f-]{36}$/);
  });

  it.each([
    ["free", "starter", "Starter"],
    ["starter", "pro", "Pro"],
  ])("shows the %s quota upgrade at 80% and at the cap", async (plan, nextPlan, name) => {
    const account = await createAccount({ plan, monthlyQuota: 5 });
    const url = `${BASE}/pricing?upgrade=${nextPlan}#plan-${nextPlan}`;
    const headers = [];
    for (let i = 0; i < 5; i++) {
      const response = await call("/v1/prices/steam?region=us&limit=1", { key: account.key });
      expect(response.status).toBe(200);
      headers.push(response.headers.get("X-Quota-Upgrade"));
    }
    expect(headers).toEqual([
      null,
      null,
      null,
      `<${url}>; plan="${name}"; threshold=80`,
      `<${url}>; plan="${name}"; threshold=100`,
    ]);
    const usage = await (await call("/v1/usage", { key: account.key })).json();
    expect(usage).toMatchObject({ upgrade: { threshold: 100, nextPlan, url } });
    const denial = await call("/v1/prices/steam?region=us&limit=1", { key: account.key });
    expect(denial.status).toBe(429);
    expect(denial.headers.get("X-Quota-Upgrade")).toBe(headers.at(-1));
    expect(await denial.json()).toMatchObject({
      error: { code: "quota_exceeded", message: expect.stringContaining(name), help: url },
    });
  });

  it("returns 429 quota_exceeded with Retry-After until the month ends", async () => {
    const account = await createAccount({ monthlyQuota: 2 });
    expect((await call(DATA_PATH, { key: account.key })).status).toBe(200);
    const second = await call(DATA_PATH, { key: account.key });
    expect(second.headers.get("X-Quota-Remaining")).toBe("0");
    const limited = await call(DATA_PATH, { key: account.key });
    expect(limited.status).toBe(429);
    const { error } = (await limited.clone().json()) as {
      error: { message: string; help?: string };
    };
    expect(error.message).toContain("used all 2 requests of its quota for this month");
    expect(error.help).toBe(`${BASE}/pricing?upgrade=starter#plan-starter`);
    expect(await errorCode(limited)).toBe("quota_exceeded");
    const now = new Date();
    const monthEnd = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
    expect(
      Math.abs(Number(limited.headers.get("Retry-After")) - (monthEnd - Date.now()) / 1000),
    ).toBeLessThan(5);
  });

  it("a concurrent burst of 300 requests on a quota of 40 serves at most 40 and reports exact usage", async () => {
    const account = await createAccount({ monthlyQuota: 40, requestsPerMinute: 10_000 });
    const responses = await Promise.all(
      Array.from({ length: 300 }, () => call(DATA_PATH, { key: account.key })),
    );
    const ok = responses.filter((r) => r.status === 200).length;
    const limited = responses.filter((r) => r.status === 429).length;
    expect(ok).toBe(40);
    expect(limited).toBe(260);
    const usage = (await (await call("/v1/usage", { key: account.key })).json()) as {
      quota: { used: number; reserved: number; remaining: number; limit: number };
    };
    expect(usage.quota).toMatchObject({ remaining: 0, limit: 40 });
    expect(usage.quota.used + usage.quota.reserved).toBe(40);
  });

  it("plan and override changes apply through the limiter", async () => {
    const account = await createAccount({ requestsPerMinute: 1 });
    expect((await call(DATA_PATH, { key: account.key })).status).toBe(200);
    expect((await call(DATA_PATH, { key: account.key })).status).toBe(429);
    const patched = await admin(`/v1/admin/accounts/${account.accountId}`, "PATCH", {
      requestsPerMinute: null,
      plan: "pro",
    });
    expect(((await patched.json()) as { account: { limits: unknown } }).account.limits).toEqual({
      requestsPerMinute: 1_200,
      monthlyQuota: 2_000_000,
    });
    const { forgetKey } = await import("../src/routes");
    forgetKey(env, account.keyId);
    expect((await call(DATA_PATH, { key: account.key })).status).toBe(200);
  });

  it.each([
    ["limiter_unavailable", new Error("down")],
    [
      "limiter_contention",
      new HttpError(
        503,
        "limiter_contention",
        "Too many concurrent requests for this key; retry shortly",
        { "Retry-After": "1" },
      ),
    ],
  ])("fails closed with 503 and %s when admission fails", async (code, error) => {
    const account = await createAccount();
    const broken = {
      ...env,
      LIMITER: {
        idFromName: () => ({}),
        get: () => ({ acquire: () => Promise.reject(error) }),
      } as unknown as typeof env.LIMITER,
    };
    const request = new Request(`${BASE}${DATA_PATH}`, {
      headers: { Authorization: `Bearer ${account.key}` },
    });
    const response = await worker.fetch(request, broken, createExecutionContext());
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("1");
    expect(await errorCode(response)).toBe(code);
  });

  it("fails closed with 503 when the management limiter is unreachable", async () => {
    const account = await createAccount();
    const unavailable = () => Promise.reject(new Error("down"));
    const broken = {
      ...env,
      LIMITER: {
        idFromName: () => ({}),
        get: () => ({ usage: unavailable }),
      } as unknown as typeof env.LIMITER,
    };
    for (const [path, method] of [
      ["/v1/account", "GET"],
      ["/v1/keys", "POST"],
    ]) {
      const request = new Request(`${BASE}${path}`, {
        method,
        headers: { Authorization: `Bearer ${account.key}` },
      });
      const response = await worker.fetch(request, broken, createExecutionContext());
      expect(response.status).toBe(503);
      expect(response.headers.get("Retry-After")).toBe("1");
      expect(await errorCode(response)).toBe("limiter_unavailable");
    }
  });
});

describe("hot path", () => {
  it("uses a fresh session per data read and reads account state from the primary", async () => {
    const { key } = await createAccount();
    const probe = instrumentedEnv();
    expect((await probe.fetch("/v1/prices/steam?region=us&limit=77", { key })).status).toBe(200);
    expect((await probe.fetch("/v1/prices/steam?region=us&limit=78", { key })).status).toBe(200);
    expect((await probe.fetch("/v1/account", { key })).status).toBe(200);

    expect(probe.sessions.map(({ constraint }) => constraint)).toEqual([
      "first-primary",
      "first-unconstrained",
      "first-unconstrained",
    ]);
    expect(probe.sessions[0].statements).toHaveLength(1);
    for (const { statements } of probe.sessions.slice(1)) {
      expect(statements).toHaveLength(3);
      expect(statements.every((sql) => /^SELECT/.test(sql))).toBe(true);
    }
  });

  it("does no D1 writes at all, and no D1 reads once the key is cached", async () => {
    const account = await createAccount({ requestsPerMinute: 100_000 });
    const probe = instrumentedEnv();
    const { Router } = await import("../src/routes");
    const local = new Router([
      {
        method: "GET",
        pattern: "/v1/test/noop",
        auth: "key",
        handler: async () => Response.json({ ok: true }),
      },
    ]);
    for (let i = 0; i < 200; i++) {
      const response = await local.handle(
        new Request(`${BASE}/v1/test/noop`, {
          headers: { Authorization: `Bearer ${account.key}` },
        }),
        probe.env,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);
    }
    expect(probe.statements).toHaveLength(1);
    expect(probe.statements[0]).toMatch(/^SELECT/);
    expect(probe.points).toHaveLength(200);
  });

  it("rereads the primary once when a replica lags a migration, and nothing else", async () => {
    const account = await createAccount();
    const { Router } = await import("../src/routes");
    let failure = "";
    const local = new Router([
      {
        method: "POST",
        pattern: "/v1/test/replica",
        auth: "key",
        replicaRead: true,
        handler: async ({ db, request }) => {
          const { echo } = await request.json<{ echo: string }>();
          await db.prepare("SELECT 1").first();
          const thrown = failure;
          failure = "";
          if (thrown) throw new Error(thrown);
          return Response.json({ echo });
        },
      },
    ]);
    for (const [error, status, constraints] of [
      [
        "D1_ERROR: no such column: api_sellable: SQLITE_ERROR",
        200,
        ["first-unconstrained", "first-primary"],
      ],
      [
        "D1_ERROR: no such table: price_point: SQLITE_ERROR",
        200,
        ["first-unconstrained", "first-primary"],
      ],
      ["D1_ERROR: UNIQUE constraint failed: SQLITE_CONSTRAINT", 500, ["first-unconstrained"]],
      ["no such table: price_point", 500, ["first-unconstrained"]],
    ] as const) {
      const probe = instrumentedEnv();
      failure = error;
      const response = await local.handle(
        new Request(`${BASE}/v1/test/replica`, {
          method: "POST",
          headers: { Authorization: `Bearer ${account.key}` },
          body: JSON.stringify({ echo: "body read twice" }),
        }),
        probe.env,
        createExecutionContext(),
      );
      expect(response.status, error).toBe(status);
      if (status === 200) expect(await response.json()).toEqual({ echo: "body read twice" });
      expect(
        probe.sessions
          .map(({ constraint }) => constraint)
          .filter((c, i) => i > 0 || c !== "first-primary"),
        error,
      ).toEqual(constraints);
      expect(probe.points, error).toHaveLength(1);
    }
  });

  it("measures gateway overhead: p95 under 2 ms with warm leases", async () => {
    const account = await createAccount({ requestsPerMinute: 100_000, monthlyQuota: 1_000_000 });
    const probe = instrumentedEnv();
    for (let i = 0; i < 20; i++)
      expect((await probe.fetch(DATA_PATH, { key: account.key })).status).toBe(200);
    probe.points.length = 0;
    for (let i = 0; i < 300; i++)
      expect((await probe.fetch(DATA_PATH, { key: account.key })).status).toBe(200);
    expect(probe.points).toHaveLength(300);
    expect(probe.points.every((p) => p.blobs?.[3] === "ok")).toBe(true);
    const overheads = probe.points.map((p) => p.doubles?.[2] ?? Infinity).sort((a, b) => a - b);
    const p95 = overheads[Math.floor(overheads.length * 0.95)];
    expect(p95).toBeLessThan(2);
  });

  it("meters response time, not the lease return that keeps the invocation open for 10 s", async () => {
    // A lease ends at its rate window's minute boundary, so start early in a window to get the full lease.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 11, 15, 12, 0, 10));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const account = await createAccount({ requestsPerMinute: 100_000, monthlyQuota: 1_000_000 });
    const probe = instrumentedEnv();
    const deferred: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (work: Promise<unknown>) => void deferred.push(work),
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    const realSetTimeout = globalThis.setTimeout;
    const sleeps: number[] = [];
    const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: TimerHandler,
      ms?: number,
    ) => {
      if ((ms ?? 0) < 1_000) return realSetTimeout(handler, ms);
      sleeps.push(ms ?? 0);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    try {
      const response = await worker.fetch(
        new Request(`${BASE}${DATA_PATH}`, { headers: { Authorization: `Bearer ${account.key}` } }),
        probe.env,
        ctx,
      );
      expect(response.status).toBe(200);
      // Cause: the invocation, and so $workers.wallTimeMs, lasts until the lease expires.
      expect(deferred.length).toBeGreaterThan(0);
      expect(sleeps).toHaveLength(1);
      expect(sleeps[0]).toBeGreaterThan(0);
      expect(sleeps[0]).toBeLessThanOrEqual(LEASE_TTL_MS);
      const state = await Promise.race([
        Promise.allSettled(deferred).then(() => "settled"),
        new Promise((resolve) => realSetTimeout(() => resolve("open"), 50)),
      ]);
      expect(state).toBe("open");
    } finally {
      timer.mockRestore();
    }
    expect(probe.points).toHaveLength(1);
    const [point] = probe.points;
    expect(point.blobs?.[3]).toBe("ok");
    expect(point.doubles?.[4]).toBeGreaterThan(0);
    expect(point.doubles?.[4]).toBeLessThan(LEASE_TTL_MS);
  });

  it("writes one metering point per authenticated request, with the documented layout", async () => {
    const account = await createAccount({ requestsPerMinute: 2 });
    const probe = instrumentedEnv();
    await probe.fetch(DATA_PATH, { key: account.key });
    await probe.fetch(DATA_PATH, { key: account.key });
    await probe.fetch(DATA_PATH, { key: account.key });
    await probe.fetch(DATA_PATH);
    await probe.fetch("/v1/usage", { key: account.key });
    expect(probe.points).toHaveLength(4);
    const [ok, , limited, usage] = probe.points;
    expect(ok.indexes).toEqual([account.accountId]);
    expect(ok.blobs?.slice(0, 4)).toEqual([account.keyId, "GET", "/v1/prices/:store", "ok"]);
    expect(ok.blobs?.[4]).toMatch(/^[0-9a-f-]{36}$/);
    expect(ok.doubles?.[0]).toBe(1);
    expect(ok.doubles?.[1]).toBe(200);
    expect(ok.doubles?.[3]).toBe(1);
    for (const point of [ok, limited, usage]) {
      expect(point.doubles).toHaveLength(5);
      expect(point.doubles?.[4]).toBeGreaterThan(0);
      expect(point.doubles?.[4]).toBeGreaterThanOrEqual(point.doubles?.[2] ?? Infinity);
    }
    expect(limited.blobs?.[3]).toBe("rate_limited");
    expect(limited.doubles?.slice(0, 2)).toEqual([1, 429]);
    expect(limited.doubles?.[3]).toBe(0);
    expect(usage.blobs?.[2]).toBe("/v1/usage");
    expect(usage.doubles?.[3]).toBe(0);
    expect(new Set(probe.points.map((p) => p.blobs?.[4])).size).toBe(4);
  });

  it("keeps serving when the metering write throws", async () => {
    const account = await createAccount();
    const throwing = {
      ...env,
      METERING: {
        writeDataPoint: () => {
          throw new Error("ae down");
        },
      } as AnalyticsEngineDataset,
    };
    const response = await worker.fetch(
      new Request(`${BASE}/v1/account`, { headers: { Authorization: `Bearer ${account.key}` } }),
      throwing,
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
  });
});

describe("usage readout", () => {
  it("reports a paid account's lease grant and return against the same UTC reset", async () => {
    const { accountId, key, keyId } = await createAccount({ plan: "starter" });
    const stub = env.LIMITER.get(env.LIMITER.idFromName(accountId));
    await runInDurableObject(stub, (instance: AccountLimiter) => {
      instance.clock = () => Date.UTC(2026, 11, 15, 12, 0, 10);
    });
    const expectQuota = async (used: number, reserved: number, remaining: number) => {
      const response = await call("/v1/usage", { key });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        plan: "starter",
        period: "2026-12",
        quota: { limit: 250_000, used, reserved, remaining, resetsAt: "2027-01-01T00:00:00.000Z" },
      });
    };

    await expectQuota(0, 0, 250_000);
    const leaseId = crypto.randomUUID();
    const grant = await stub.acquire({
      leaseId,
      keyId,
      want: 8,
      account: {
        limits: { requestsPerMinute: 300, monthlyQuota: 250_000 },
        status: "active",
        revision: 1,
      },
      key: { revoked: false, expiresAt: null },
    });
    expect(grant.granted).toBe(8);
    await expectQuota(0, 8, 249_992);
    await stub.returnUnits(keyId, { leaseId, units: 5 });
    await expectQuota(3, 0, 249_997);
  });

  it("reports exact counts, never spends quota, and says when analytics are off", async () => {
    const account = await createAccount({ monthlyQuota: 3 });
    for (let i = 0; i < 3; i++) await call(DATA_PATH, { key: account.key });
    const response = await call("/v1/usage", { key: account.key });
    expect(response.status).toBe(200);
    expect(response.headers.get("RateLimit-Limit")).toBeNull();
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      accountId: account.accountId,
      plan: "free",
      quota: { remaining: 0, limit: 3 },
      breakdown: { available: false },
    });
    const quota = body.quota as { used: number; reserved: number };
    expect(quota.used + quota.reserved).toBe(3);
    const breakdown = await call("/v1/usage?breakdown=true", { key: account.key });
    expect(breakdown.status).toBe(503);
    expect(await errorCode(breakdown)).toBe("analytics_unavailable");
  });

  it("lets a paid account manage its keys at zero data quota and meters those actions as nonbillable", async () => {
    const account = await createAccount({ plan: "pro", monthlyQuota: 1 });
    const other = await createAccount();
    const probe = instrumentedEnv();
    const send = async (
      path: string,
      method: string,
      status: number,
      key = account.key,
      body?: object,
    ) => {
      const response = await probe.fetch(path, { key, method, body: body && JSON.stringify(body) });
      expect(response.status).toBe(status);
      if (path !== DATA_PATH) {
        expect(response.headers.get("X-Quota-Limit")).toBeNull();
        expect(response.headers.get("RateLimit-Limit")).toBeNull();
      }
      return response.json();
    };

    await send(DATA_PATH, "GET", 200);
    expect(await send(DATA_PATH, "GET", 429)).toMatchObject({ error: { code: "quota_exceeded" } });
    expect(await send("/v1/account", "GET", 200)).toMatchObject({
      account: { id: account.accountId, plan: "pro" },
    });
    expect(await send("/v1/keys", "GET", 200)).toMatchObject({ data: [{ id: account.keyId }] });
    const spare = (await send("/v1/keys", "POST", 201)) as { key: { id: string; secret: string } };
    const rotation = (await send(`/v1/keys/${account.keyId}/rotate`, "POST", 201, account.key, {
      graceSeconds: 0,
    })) as { key: { secret: string } };
    const replacement = rotation.key.secret;
    expect(await send("/v1/keys", "GET", 401)).toMatchObject({
      error: { code: "api_key_expired" },
    });
    await send(`/v1/keys/${spare.key.id}`, "DELETE", 200, replacement);
    expect(await send("/v1/account", "GET", 401, spare.key.secret)).toMatchObject({
      error: { code: "api_key_revoked" },
    });
    for (const [method, suffix] of [
      ["POST", "/rotate"],
      ["DELETE", ""],
    ] as const) {
      expect(
        await send(`/v1/keys/${other.keyId}${suffix}`, method, 404, replacement),
      ).toMatchObject({ error: { code: "key_not_found" } });
    }
    expect(await send(DATA_PATH, "GET", 429, replacement)).toMatchObject({
      error: { code: "quota_exceeded" },
    });
    expect(await send("/v1/usage", "GET", 200, replacement)).toMatchObject({
      quota: { limit: 1, remaining: 0 },
    });
    const held = (await (await probe.fetch("/v1/usage", { key: replacement })).json()) as {
      quota: { used: number; reserved: number };
    };
    expect(held.quota.used + held.quota.reserved).toBe(1);
    const billable = probe.points.filter((point) => point.doubles?.[3] === 1);
    expect(billable).toHaveLength(1);
    expect(billable[0].blobs?.[2]).toBe("/v1/prices/:store");
    for (const route of [
      "/v1/account",
      "/v1/keys",
      "/v1/keys/:keyId/rotate",
      "/v1/keys/:keyId",
      "/v1/usage",
    ]) {
      expect(
        probe.points.some(
          (point) =>
            point.blobs?.[2] === route &&
            (point.doubles?.[1] ?? 500) < 300 &&
            point.doubles?.[3] === 0,
        ),
      ).toBe(true);
    }
  });

  it("shares the management throttle across methods and keys with Retry-After", async () => {
    const account = await createAccount();
    const { key: second } = (await (
      await call("/v1/keys", { key: account.key, method: "POST" })
    ).json()) as { key: { secret: string } };
    const stub = env.LIMITER.get(env.LIMITER.idFromName(account.accountId));
    const fixed = Date.UTC(2026, 11, 15, 12, 0, 10);
    await runInDurableObject(stub, (instance: AccountLimiter) => {
      instance.clock = () => fixed;
    });
    // Lease expiry comes from the limiter's clock, so the Worker must read the same instant.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(fixed);
    try {
      for (let i = 0; i < 119; i++)
        await stub.usage(
          account.keyId,
          { limits: { requestsPerMinute: 60, monthlyQuota: 10 }, status: "active", revision: 1 },
          { revoked: false, expiresAt: null },
        );
      expect((await call("/v1/usage", { key: account.key })).status).toBe(200);
      for (const [path, method] of [
        ["/v1/account", "GET"],
        ["/v1/keys", "POST"],
        ["/v1/billing/checkout", "POST"],
      ]) {
        const response = await call(path, { key: second.secret, method });
        expect(response.status).toBe(429);
        expect(response.headers.get("Retry-After")).toBe("50");
        expect(await errorCode(response)).toBe("rate_limited");
      }
      expect((await call(DATA_PATH, { key: second.secret })).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("entitlements", () => {
  it("requireEntitlement and route-level entitlements return 403 entitlement_required", async () => {
    const { Router, requireEntitlement } = await import("../src/routes");
    const local = new Router([
      {
        method: "GET",
        pattern: "/v1/test/display",
        auth: "key",
        entitlement: "display",
        handler: async () => Response.json({ ok: true }),
      },
      {
        method: "GET",
        pattern: "/v1/test/inline",
        auth: "key",
        handler: async (c) => {
          requireEntitlement(c, "display");
          return Response.json({ ok: true });
        },
      },
    ]);
    const free = await createAccount();
    const internal = await createAccount({ plan: "internal" });
    for (const path of ["/v1/test/display", "/v1/test/inline"]) {
      const denied = await local.handle(
        new Request(`${BASE}${path}`, { headers: { Authorization: `Bearer ${free.key}` } }),
        env,
        createExecutionContext(),
      );
      expect(denied.status).toBe(403);
      expect(await errorCode(denied)).toBe("entitlement_required");
      const allowed = await local.handle(
        new Request(`${BASE}${path}`, { headers: { Authorization: `Bearer ${internal.key}` } }),
        env,
        createExecutionContext(),
      );
      expect(allowed.status).toBe(200);
    }
  });

  it("turns unexpected handler errors into 500 with a reference id", async () => {
    const { Router } = await import("../src/routes");
    const local = new Router([
      {
        method: "GET",
        pattern: "/v1/test/boom",
        auth: "key",
        handler: async () => {
          throw new Error("boom");
        },
      },
    ]);
    const account = await createAccount();
    const response = await local.handle(
      new Request(`${BASE}/v1/test/boom`, { headers: { Authorization: `Bearer ${account.key}` } }),
      env,
      createExecutionContext(),
    );
    expect(response.status).toBe(500);
    expect(await errorCode(response)).toBe("internal_error");
  });
});

describe("admin", () => {
  it("rejects missing or wrong admin tokens, and API keys", async () => {
    const account = await createAccount();
    for (const headers of [
      {},
      { Authorization: "Bearer wrong" },
      { Authorization: `Bearer ${account.key}` },
    ] as Record<string, string>[]) {
      const response = await call("/v1/admin/accounts", { method: "POST", headers, body: "{}" });
      expect(response.status).toBe(401);
      expect(await errorCode(response)).toBe("invalid_admin_token");
    }
  });

  it("hides admin routes when no admin token is configured", async () => {
    const response = await worker.fetch(
      new Request(`${BASE}/v1/admin/accounts`, {
        method: "POST",
        headers: { Authorization: "Bearer test-admin-token" },
      }),
      { ...env, ADMIN_TOKEN_SHA256: undefined },
      createExecutionContext(),
    );
    expect(response.status).toBe(404);
  });

  it("validates account input", async () => {
    expect(await errorCode(await admin("/v1/admin/accounts", "POST", {}))).toBe("invalid_request");
    expect(
      await errorCode(await admin("/v1/admin/accounts", "POST", { name: "x", plan: "gold" })),
    ).toBe("invalid_plan");
    expect(
      await errorCode(await admin("/v1/admin/accounts", "POST", { name: "x", monthlyQuota: 0 })),
    ).toBe("invalid_request");
    expect(await errorCode(await admin("/v1/admin/accounts/acct_bad", "GET"))).toBe(
      "account_not_found",
    );
    expect(
      await errorCode(
        await admin("/v1/admin/accounts/acct_aaaaaaaaaaaaaaaa", "PATCH", { plan: "pro" }),
      ),
    ).toBe("account_not_found");
    const account = await createAccount();
    expect(
      await errorCode(
        await admin(`/v1/admin/accounts/${account.accountId}`, "PATCH", { status: "gone" }),
      ),
    ).toBe("invalid_request");
    expect(
      await errorCode(
        await admin(`/v1/admin/accounts/${account.accountId}`, "PATCH", { plan: "gold" }),
      ),
    ).toBe("invalid_plan");
  });

  it("reads accounts, issues and revokes keys", async () => {
    const account = await createAccount({ email: "ops@example.com", plan: "starter" });
    const read = (await (await admin(`/v1/admin/accounts/${account.accountId}`)).json()) as {
      account: { plan: string; email: string };
      keys: unknown[];
    };
    expect(read.account).toMatchObject({ plan: "starter", email: "ops@example.com" });
    expect(read.keys).toHaveLength(1);
    const issued = await admin(`/v1/admin/accounts/${account.accountId}/keys`, "POST", {
      name: "second",
    });
    expect(issued.status).toBe(201);
    const { key } = (await issued.json()) as { key: { id: string; secret: string } };
    expect((await call("/v1/account", { key: key.secret })).status).toBe(200);
    expect(
      (await admin(`/v1/admin/accounts/${account.accountId}/keys/${key.id}`, "DELETE")).status,
    ).toBe(200);
    expect(await errorCode(await call("/v1/account", { key: key.secret }))).toBe("api_key_revoked");
  });
});

describe("routing and OpenAPI", () => {
  it("returns 405 with Allow for a wrong method and 404 for unknown paths", async () => {
    const response = await call("/v1/keys", { method: "PATCH" });
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET, POST");
    expect((await call("/v2/anything")).status).toBe(404);
  });

  it("returns 400 invalid_path for malformed percent-encoding in a path parameter", async () => {
    const response = await call("/v1/keys/%E0%A4%A/rotate", { method: "POST" });
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("invalid_path");
    expect(response.headers.get("X-Request-Id")).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("returns the same request reference and a recovery link for route validation failures", async () => {
    const { key } = await createAccount();
    for (const [path, code] of [
      ["/v1/prices/steam/1245620?region=xx", "invalid_region"],
      ["/v1/games/bad-id", "invalid_game_id"],
      ["/v1/no-such-route", "not_found"],
    ]) {
      const response = await call(path, { key });
      expect(await response.json()).toMatchObject({
        error: {
          code,
          referenceId: response.headers.get("X-Request-Id"),
          help: `${BASE}/docs#error-${code}`,
        },
      });
    }
  });

  it.each([
    { paidRead: "off", webhooks: "off" },
    { paidRead: "on", webhooks: "off" },
    { paidRead: "off", webhooks: "on" },
    { paidRead: "on", webhooks: "on" },
  ] as const)(
    "documents the Worker's routes with paid news $paidRead and webhooks $webhooks",
    async ({ paidRead, webhooks }) => {
      const bindings = { ...env, NEWS_PAID_READ: paidRead, NEWS_WEBHOOKS: webhooks };
      const response = await worker.fetch(
        new Request(BASE + "/v1/openapi.json"),
        bindings,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);
      const document = (await response.json()) as ReturnType<typeof openApiDocument>;
      expect(document.openapi).toBe("3.1.0");
      expect(document.info).toMatchObject({
        termsOfService: "/terms",
        contact: { name: "TWO Gaming LLC", email: "api@togetherweown.com", url: "/contact" },
      });
      expect(document.info).not.toHaveProperty("license");
      expect(document.info).not.toHaveProperty("x-attribution");
      const webhooksEnabled = paidRead === "on" && webhooks === "on";
      expect(Object.hasOwn(document.paths, "/v1/news-webhooks")).toBe(webhooksEnabled);
      expect(Object.hasOwn(document.webhooks, "gameNewsPublished")).toBe(webhooksEnabled);
      if (webhooksEnabled) {
        const item =
          document.webhooks.gameNewsPublished?.post.requestBody.content["application/json"].schema
            .properties.item;
        expect(item).toMatchObject({
          additionalProperties: false,
          properties: { source: { const: "Steam" } },
        });
      }
      const documented = Object.entries(document.paths)
        .flatMap(([path, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${path}`))
        .sort();
      const served = router.routes
        .filter(
          (r) => r.pattern !== "/mcp" && (r.auth !== "key" || r.enabled?.(bindings) !== false),
        )
        .map((r) => `${r.method} ${r.pattern.replace(/:(\w+)/g, "{$1}")}`)
        .sort();
      expect(documented).toEqual(served);
    },
  );

  it("lists public plans without the internal plan", async () => {
    const plans = (await (await call("/v1/plans")).json()) as { data: { id: string }[] };
    expect(plans.data.map((p) => p.id)).toEqual(["free", "starter", "pro", "business"]);
  });
});
