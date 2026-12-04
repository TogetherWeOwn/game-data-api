import { describe, expect, it } from "vitest";
import { keyRecordFromRow, KeyResolver, limitsFromRow, presentedKey } from "../src/auth";
import { issueKey } from "../src/keys";

describe("key records", () => {
  it("falls back to free limits for an unknown plan and applies overrides", () => {
    expect(limitsFromRow({ plan: "gold", rpm_override: null, quota_override: null })).toEqual({ requestsPerMinute: 60, monthlyQuota: 10_000 });
    expect(limitsFromRow({ plan: "pro", rpm_override: 5, quota_override: 7 })).toEqual({ requestsPerMinute: 5, monthlyQuota: 7 });
    const record = keyRecordFromRow({ id: "k", account_id: "a", key_hash: "h", status: "active", expires_at: null, plan: "gold", account_status: "active", rpm_override: null, quota_override: null, revision: 1, activation_pending: 0 });
    expect(record).toMatchObject({ plan: "free", expiresAt: null });
  });

  it("reads Bearer first, then X-API-Key, never the query string", () => {
    expect(presentedKey(new Request("https://x/?api_key=abc"))).toBeNull();
    expect(presentedKey(new Request("https://x/", { headers: { Authorization: "bearer  abc " } }))).toBe("abc");
    expect(presentedKey(new Request("https://x/", { headers: { Authorization: "Token abc", "X-API-Key": "def" } }))).toBe("");
    expect(presentedKey(new Request("https://x/", { headers: { "X-API-Key": "def" } }))).toBe("def");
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
          ? { keyId: id, accountId: "acct_x", keyHash: key.hash, keyStatus: "active", expiresAt: null, plan: "free", accountStatus: "active", limits: { requestsPerMinute: 1, monthlyQuota: 1 }, revision: 1, activationPending: false }
          : null;
      },
      () => now,
      2,
    );
    const request = (k: string) => new Request("https://x/", { headers: { Authorization: `Bearer ${k}` } });
    await resolver.authenticate(request(key.plaintext), "test");
    await resolver.authenticate(request(key.plaintext), "test");
    expect(loads).toEqual([key.id]);
    const unknown = await issueKey("test");
    await expect(resolver.authenticate(request(unknown.plaintext), "test")).rejects.toMatchObject({ code: "invalid_api_key" });
    await expect(resolver.authenticate(request(unknown.plaintext), "test")).rejects.toMatchObject({ code: "invalid_api_key" });
    expect(loads).toEqual([key.id, unknown.id]);
    now = 30_000;
    await resolver.authenticate(request(key.plaintext), "test");
    expect(loads).toEqual([key.id, unknown.id, key.id]);
    // Size bound: a third id evicts the oldest entry.
    const third = await issueKey("test");
    await expect(resolver.authenticate(request(third.plaintext), "test")).rejects.toThrow();
    await expect(resolver.authenticate(request(unknown.plaintext), "test")).rejects.toThrow();
    expect(loads.at(-1)).toBe(unknown.id);
  });
});
