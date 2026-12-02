import { describe, expect, it } from "vitest";
import { isAccountId, isKeyId, issueKey, newAccountId, parseKey, sha256Hex, timingSafeEqualText } from "../src/keys";

describe("API key format", () => {
  it("issues env-tagged keys whose id, prefix and hash line up", async () => {
    const key = await issueKey("test");
    expect(key.plaintext).toMatch(/^gda_test_[a-z2-7]{16}_[0-9A-Za-z]{38}$/);
    expect(key.prefix).toBe(`gda_test_${key.id}`);
    expect(key.last4).toBe(key.plaintext.slice(-4));
    expect(key.hash).toBe(await sha256Hex(key.plaintext));
    expect(key.hash).not.toContain(key.plaintext.slice(-38, -6));
    expect(isKeyId(key.id)).toBe(true);
    expect(parseKey(key.plaintext)).toEqual({ ok: true, env: "test", id: key.id, plaintext: key.plaintext });
    expect(parseKey((await issueKey("live")).plaintext)).toMatchObject({ ok: true, env: "live" });
  });

  it("issues unique keys", async () => {
    const keys = await Promise.all(Array.from({ length: 200 }, () => issueKey("test")));
    expect(new Set(keys.map((k) => k.plaintext)).size).toBe(200);
    expect(new Set(keys.map((k) => k.id)).size).toBe(200);
  });

  it("rejects any single-character change through the checksum, without I/O", async () => {
    const key = (await issueKey("test")).plaintext;
    const secretStart = key.lastIndexOf("_") + 1;
    for (let i = secretStart; i < key.length; i++) {
      const swapped = key[i] === "a" ? "b" : "a";
      expect(parseKey(key.slice(0, i) + swapped + key.slice(i + 1))).toEqual({ ok: false });
    }
  });

  it("rejects malformed strings", () => {
    for (const bad of ["", "gda_test_", "sk_test_abc", "gda_prod_aaaaaaaaaaaaaaaa_" + "a".repeat(38), "gda_test_AAAAAAAAAAAAAAAA_" + "a".repeat(38), "gda_test_aaaaaaaaaaaaaaaa_" + "a".repeat(37)]) {
      expect(parseKey(bad)).toEqual({ ok: false });
    }
  });

  it("creates account ids in the expected shape", () => {
    expect(isAccountId(newAccountId())).toBe(true);
    expect(isAccountId("acct_x")).toBe(false);
  });

  it("compares in constant time and handles length mismatches", () => {
    expect(timingSafeEqualText("abc", "abc")).toBe(true);
    expect(timingSafeEqualText("abc", "abd")).toBe(false);
    expect(timingSafeEqualText("abc", "abcd")).toBe(false);
  });
});
