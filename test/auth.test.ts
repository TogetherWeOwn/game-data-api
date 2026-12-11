import { describe, expect, it } from "vitest";
import { keyRecordFromRow, KeyResolver, limitsFromRow, presentedKey } from "../src/auth";
import { issueKey } from "../src/keys";

describe("key records", () => {
  it("falls back to free limits for an unknown plan and applies overrides", () => {
    expect(limitsFromRow({ plan: "gold", rpm_override: null, quota_override: null })).toEqual({
      requestsPerMinute: 60,
      monthlyQuota: 10_000,
    });
    expect(limitsFromRow({ plan: "pro", rpm_override: 5, quota_override: 7 })).toEqual({
      requestsPerMinute: 5,
      monthlyQuota: 7,
    });
    const record = keyRecordFromRow({
      id: "k",
      account_id: "a",
      key_hash: "h",
      status: "active",
      expires_at: null,
      plan: "gold",
      account_status: "active",
      rpm_override: null,
      quota_override: null,
      revision: 1,
      activation_pending: 0,
    });
    expect(record).toMatchObject({ plan: "free", expiresAt: null });
  });

  it("reads Bearer first, then X-API-Key, never the query string", () => {
    expect(presentedKey(new Request("https://x/?api_key=abc"))).toBeNull();
    expect(
      presentedKey(new Request("https://x/", { headers: { Authorization: "bearer  abc " } })),
    ).toBe("abc");
    expect(
      presentedKey(
        new Request("https://x/", { headers: { Authorization: "Token abc", "X-API-Key": "def" } }),
      ),
    ).toBe("");
    expect(presentedKey(new Request("https://x/", { headers: { "X-API-Key": "def" } }))).toBe(
      "def",
    );
  });
});

describe("KeyResolver cache", () => {
  it("caches lookups (including misses) for 30 s and bounds its size", async () => {
    const key = await issueKey("test");
    const loads: string[] = [];
    let now = 0;
    const resolver = new KeyResolver(
      async (id) => {
        loads.push(id);
        return id === key.id
          ? {
              keyId: id,
              accountId: "acct_x",
              keyHash: key.hash,
              keyStatus: "active",
              expiresAt: null,
              plan: "free",
              accountStatus: "active",
              limits: { requestsPerMinute: 1, monthlyQuota: 1 },
              revision: 1,
              activationPending: false,
            }
          : null;
      },
      () => now,
      2,
    );
    const request = (k: string) =>
      new Request("https://x/", { headers: { Authorization: `Bearer ${k}` } });
    await resolver.authenticate(request(key.plaintext), "test");
    await resolver.authenticate(request(key.plaintext), "test");
    expect(loads).toEqual([key.id]);
    const unknown = await issueKey("test");
    await expect(resolver.authenticate(request(unknown.plaintext), "test")).rejects.toMatchObject({
      code: "invalid_api_key",
    });
    await expect(resolver.authenticate(request(unknown.plaintext), "test")).rejects.toMatchObject({
      code: "invalid_api_key",
    });
    expect(loads).toEqual([key.id, unknown.id]);
    now = 30_000;
    await resolver.authenticate(request(key.plaintext), "test");
    expect(loads).toEqual([key.id, unknown.id, key.id]);
    const third = await issueKey("test");
    await expect(resolver.authenticate(request(third.plaintext), "test")).rejects.toThrow();
    await expect(resolver.authenticate(request(unknown.plaintext), "test")).rejects.toThrow();
    expect(loads.at(-1)).toBe(unknown.id);
  });
});

describe("KeyResolver entitlement refresh", () => {
  it("reloads a cached row only once it is a second old and shares a concurrent reload", async () => {
    const key = await issueKey("test");
    let plan: "free" | "starter" = "free";
    let loads = 0;
    let now = 0;
    const resolver = new KeyResolver(
      async (id) => {
        loads++;
        return {
          keyId: id,
          accountId: "acct_x",
          keyHash: key.hash,
          keyStatus: "active",
          expiresAt: null,
          plan,
          accountStatus: "active",
          limits: { requestsPerMinute: 1, monthlyQuota: 1 },
          revision: loads,
          activationPending: false,
        };
      },
      () => now,
    );
    const request = new Request("https://x/", {
      headers: { Authorization: `Bearer ${key.plaintext}` },
    });
    expect(await resolver.refresh(key.id)).toBe(false);
    expect((await resolver.authenticate(request, "test")).plan).toBe("free");
    plan = "starter";
    now = 999;
    expect(await resolver.refresh(key.id)).toBe(false);
    expect((await resolver.authenticate(request, "test")).plan).toBe("free");
    now = 1_000;
    expect(await Promise.all([resolver.refresh(key.id), resolver.refresh(key.id)])).toEqual([
      true,
      true,
    ]);
    expect(loads).toBe(2);
    expect((await resolver.authenticate(request, "test")).plan).toBe("starter");
    expect(await resolver.refresh(key.id)).toBe(false);
  });

  it("keeps the cached row when the reload fails", async () => {
    const key = await issueKey("test");
    let fail = false;
    let now = 0;
    const resolver = new KeyResolver(
      async (id) => {
        if (fail) throw new Error("D1 busy");
        return {
          keyId: id,
          accountId: "acct_x",
          keyHash: key.hash,
          keyStatus: "active",
          expiresAt: null,
          plan: "free",
          accountStatus: "active",
          limits: { requestsPerMinute: 1, monthlyQuota: 1 },
          revision: 1,
          activationPending: false,
        };
      },
      () => now,
    );
    const request = new Request("https://x/", {
      headers: { Authorization: `Bearer ${key.plaintext}` },
    });
    await resolver.authenticate(request, "test");
    fail = true;
    now = 5_000;
    expect(await resolver.refresh(key.id)).toBe(false);
    expect((await resolver.authenticate(request, "test")).plan).toBe("free");
  });

  it("does not load when the gate refuses, and keeps a newer entry written during the load", async () => {
    const key = await issueKey("test");
    let plan: "free" | "starter" = "free";
    let loads = 0;
    let release: (() => void) | undefined;
    let hold = false;
    let now = 0;
    const resolver = new KeyResolver(
      async (id) => {
        loads++;
        const row = {
          keyId: id,
          accountId: "acct_x",
          keyHash: key.hash,
          keyStatus: "active" as const,
          expiresAt: null,
          plan,
          accountStatus: "active" as const,
          limits: { requestsPerMinute: 1, monthlyQuota: 1 },
          revision: loads,
          activationPending: false,
        };
        if (hold) await new Promise<void>((resolve) => (release = resolve));
        return row;
      },
      () => now,
    );
    const request = new Request("https://x/", {
      headers: { Authorization: `Bearer ${key.plaintext}` },
    });
    await resolver.authenticate(request, "test");
    now = 2_000;
    expect(await resolver.refresh(key.id, () => Promise.reject(new Error("gated")))).toBe(false);
    expect(loads).toBe(1);

    hold = true;
    const reload = resolver.refresh(key.id);
    await Promise.resolve();
    resolver.forget(key.id);
    hold = false;
    plan = "starter";
    expect((await resolver.authenticate(request, "test")).plan).toBe("starter");
    release?.();
    expect(await reload).toBe(true);
    expect((await resolver.authenticate(request, "test")).plan).toBe("starter");
  });
});
