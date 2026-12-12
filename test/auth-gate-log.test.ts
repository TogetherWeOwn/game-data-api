import { describe, expect, it } from "vitest";
import { AUTH_GATE_LOG_INTERVAL_MS, createAuthGateDenialLog, ipBucket } from "../src/auth-gate-log";

const denial = { route: "/v1/deals", colo: "CDG", ip: "203.0.113.77", build: "abc123" };

function recorder() {
  let clock = 1_000_000;
  const lines: Record<string, unknown>[] = [];
  const record = createAuthGateDenialLog(() => clock, (line) => lines.push(line));
  return { record, lines, advance: (ms: number) => (clock += ms) };
}

describe("auth_gate_denied log", () => {
  it("logs the first denial at once and carries suppressed denials into the next line", () => {
    const { record, lines, advance } = recorder();
    record(denial);
    expect(lines).toHaveLength(1);
    for (let i = 0; i < 500; i++) record(denial);
    expect(lines).toHaveLength(1);
    advance(AUTH_GATE_LOG_INTERVAL_MS - 1);
    record(denial);
    expect(lines).toHaveLength(1);
    advance(1);
    record(denial);
    expect(lines).toHaveLength(2);
    expect(lines.map((line) => line.denials)).toEqual([1, 502]);
    expect(lines[1]).toMatchObject({
      event: "auth_gate_denied", build: "abc123", route: "/v1/deals", colo: "CDG",
      ip_bucket: "203.0.113.0/24", interval_ms: AUTH_GATE_LOG_INTERVAL_MS,
    });
  });

  it("bounds volume to one line per interval however many denials arrive", () => {
    const { record, lines, advance } = recorder();
    for (let second = 0; second < 60; second++) {
      for (let i = 0; i < 200; i++) record({ ...denial, ip: `198.51.${i % 250}.9` });
      advance(1_000);
    }
    expect(lines.length).toBeLessThanOrEqual(6);
    expect(lines.reduce((sum, line) => sum + (line.denials as number), 0)).toBeGreaterThan(10_000);
  });

  it("logs only fixed fields: no full address, key, account or path", () => {
    const { record, lines } = recorder();
    record({ route: "/v1/prices/:store/:productId", colo: "CDG", ip: "2001:db8:abcd:12::1", build: undefined });
    expect(Object.keys(lines[0]).sort()).toEqual(["build", "colo", "denials", "event", "interval_ms", "ip_bucket", "route"]);
    expect(JSON.stringify(lines[0])).not.toMatch(/2001:db8:abcd:12|::1\b/);
    expect(lines[0].ip_bucket).toBe("2001:db8:abcd::/48");
  });

  it("never throws into the request when logging fails", () => {
    const record = createAuthGateDenialLog(() => 0, () => {
      throw new Error("console unavailable");
    });
    expect(() => record(denial)).not.toThrow();
  });

  it("truncates addresses to a bucket", () => {
    expect(ipBucket("203.0.113.9")).toBe("203.0.113.0/24");
    expect(ipBucket("::ffff:203.0.113.9")).toBe("203.0.113.0/24");
    expect(ipBucket("2001:DB8::1")).toBe("2001:db8:0::/48");
    expect(ipBucket("::1")).toBe("0:0:0::/48");
    expect(ipBucket(null)).toBe("unknown");
    expect(ipBucket("not an address")).toBe("unknown");
    expect(ipBucket("gg:hh:ii::1")).toBe("unknown");
  });
});
