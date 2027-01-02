import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { DAY_MS } from "../src/prices/engine";
import { BASE, createAccount, migrate } from "./helpers";

async function historyReads(key, productId, onlySecondLocation) {
  let completed = 0;
  const wrap = (statement) => ({
    bind: (...args) => wrap(statement.bind(...args)),
    async all() {
      const result = await statement.all();
      completed++;
      if (onlySecondLocation && completed !== 2) {
        delete result.meta.served_by_primary;
        delete result.meta.served_by_region;
        delete result.meta.served_by_colo;
      }
      return result;
    },
  });
  const DB = {
    prepare: env.DB.prepare.bind(env.DB),
    batch: env.DB.batch.bind(env.DB),
    withSession(constraint) {
      const session = env.DB.withSession(constraint);
      if (constraint !== "first-unconstrained") return session;
      return { prepare: (sql) => wrap(session.prepare(sql)) };
    },
  };

  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const request = new Request(`${BASE}/v1/prices/steam/${productId}/history?region=us`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  const response = await worker.fetch(request, { ...env, DB }, createExecutionContext());
  expect(response.status).toBe(200);
  expect(response.headers.get("X-Read-Cache")).toBe("miss");
  expect(await response.json()).toMatchObject({ productId, changes: [], next: null });
  // Empty changes and points need a third read to distinguish old history from an unknown product.
  expect(completed).toBe(3);
  const events = log.mock.calls.map(([line]) => line).filter((line) => line?.event === "d1_serve");
  log.mockRestore();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    route: "/v1/prices/:store/:productId/history",
    status: 200,
    served_by_primary: true,
    replica_reads: 0,
    reads: expect.any(Number),
  });
  return events[0].reads;
}

let controlReads;
let lateLocationReads;

beforeAll(async () => {
  await migrate();
  const { key } = await createAccount({ plan: "free" });
  // Separate cache keys, each with a public snapshot outside the Free plan's seven days.
  for (const productId of ["1234801", "1234802"]) {
    await env.DB.prepare(
      `INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status,
         state_key, source_route, fetch_step, api_sellable, source_ref)
       VALUES ('steam', ?1, 'us', ?2, 'unavailable', 'old', 'store_api', 'direct', 1, 'synthetic')`,
    )
      .bind(productId, Date.now() - 30 * DAY_MS)
      .run();
  }
  vi.spyOn(Math, "random").mockReturnValue(0);
  try {
    controlReads = await historyReads(key, "1234801", false);
    lateLocationReads = await historyReads(key, "1234802", true);
  } finally {
    vi.restoreAllMocks();
  }
});

it("logs all three history reads when all results report the primary", () => {
  expect(controlReads).toBe(3);
});

it("bug cdd87cc3: logs all three history reads when only the second reports a location", () => {
  expect(lateLocationReads).toBe(3);
});
