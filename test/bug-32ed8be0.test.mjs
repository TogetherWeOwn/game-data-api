import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { BASE, createAccount, migrate } from "./helpers";

async function sampledLookup(key, reportingIndex) {
  const withSession = env.DB.withSession.bind(env.DB);
  let reported = false;
  vi.spyOn(env.DB, "withSession").mockImplementation((constraint) => {
    const session = withSession(constraint);
    const batch = session.batch.bind(session);
    vi.spyOn(session, "batch").mockImplementation(async (statements) => {
      const results = await batch(statements);
      // Miniflare supplies a primary flag on every result. D1 makes it optional per result.
      for (const { meta } of results) delete meta.served_by_primary;
      results[reportingIndex].meta.served_by_primary = false;
      reported = true;
      return results;
    });
    return session;
  });
  vi.spyOn(Math, "random").mockReturnValue(0);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const response = await worker.fetch(
      new Request(`${BASE}/v1/prices/steam?ids=620&region=us`, {
        headers: { Authorization: `Bearer ${key}` },
      }),
      { ...env, BUILD_COMMIT: `batch-${reportingIndex}` },
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Read-Cache")).toBe("miss");
    expect((await response.json()).items).toEqual([
      { store: "steam", productId: "620", prices: null, error: "not_tracked" },
    ]);
    expect(reported).toBe(true);
    return log.mock.calls.map(([line]) => line).filter((line) => line?.event === "d1_serve");
  } finally {
    vi.restoreAllMocks();
  }
}

const replicaRead = {
  route: "/v1/prices/:store",
  status: 200,
  reads: 1,
  replica_reads: 1,
  served_by_primary: false,
};

// Keep both HTTP checks outside the expected failure so a broken request fails the suite.
let firstOnly, secondOnly;
beforeAll(async () => {
  await migrate();
  const { key } = await createAccount();
  firstOnly = await sampledLookup(key, 0);
  secondOnly = await sampledLookup(key, 1);
});

it("logs one replica read when only the first statement reports it", () => {
  expect(firstOnly).toMatchObject([replicaRead]);
});

it("bug 32ed8be0: logs one replica read when only the second statement reports it", () => {
  expect(secondOnly).toMatchObject([replicaRead]);
});
