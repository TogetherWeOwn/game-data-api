import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import fixture from "./fixtures/catalog/release-availability.sql?raw";
import { admin, call, createAccount, migrate } from "./helpers";

const game = "b8a60000-1000-4000-8000-000000000001";
const lows = `/v1/games/${game}/prices/lows?region=us`;

// Let D1 finish the read, then delay delivery of the unchanged result.
async function holdLows(key) {
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const statement = Object.getPrototypeOf(env.DB.prepare("SELECT 1"));
  const first = statement.first;
  const read = vi.spyOn(statement, "first").mockImplementationOnce(async function (...args) {
    const row = await first.apply(this, args);
    ready.resolve();
    await release.promise;
    return row;
  });
  const response = call(lows, { key });
  try {
    const earlyResponse = await Promise.race([ready.promise, response]);
    if (earlyResponse)
      throw new Error(`Request returned ${earlyResponse.status} before the key read`);
  } finally {
    read.mockRestore();
  }
  return () => {
    release.resolve();
    return response;
  };
}

async function retryAfterUpgrade({ freeFinishesLast }) {
  const { key, accountId } = await createAccount({ plan: "free" });
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    const denied = await call(lows, { key });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { code: "entitlement_required" } });

    clock.mockReturnValue(start + 30_000);
    const finishFree = await holdLows(key);
    const upgrade = await admin(`/v1/admin/accounts/${accountId}`, "PATCH", { plan: "starter" });
    expect(upgrade.status).toBe(200);
    clock.mockReturnValue(start + 30_001);
    const finishStarter = await holdLows(key);
    if (!freeFinishesLast) await finishFree();
    expect((await finishStarter()).status).toBe(200);
    if (freeFinishesLast) await finishFree();

    const account = await call("/v1/account", { key });
    expect(await account.json()).toMatchObject({ account: { plan: "starter" } });
    const statuses = [];
    for (const elapsed of [30_002, 30_999, 31_000]) {
      clock.mockReturnValue(start + elapsed);
      const retry = await call(lows, { key });
      if (retry.status === 200) {
        expect(await retry.json()).toMatchObject({ data: { id: game } });
      } else {
        expect(retry.status).toBe(403);
        expect(await retry.json()).toMatchObject({ error: { code: "entitlement_required" } });
      }
      statuses.push(retry.status);
    }
    return statuses;
  } finally {
    clock.mockRestore();
  }
}

let freeFirst, freeLast;
beforeAll(async () => {
  await migrate();
  await env.DB.batch(
    fixture
      .split(";")
      .filter((sql) => sql.trim())
      .map((sql) => env.DB.prepare(sql)),
  );
  freeFirst = await retryAfterUpgrade({ freeFinishesLast: false });
  freeLast = await retryAfterUpgrade({ freeFinishesLast: true });
});

it("keeps historical lows available when the Free read finishes before Starter", () => {
  expect(freeFirst).toEqual([200, 200, 200]);
});

it("bug b70fed75: Starter keeps access to historical lows when an older Free read finishes last", () => {
  expect(freeLast).toEqual([200, 200, 200]);
});
