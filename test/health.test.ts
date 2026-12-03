import { applyD1Migrations, createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { version } from "../package.json";
import worker from "../src/index";

const healthUrl = "https://game-data-api.test/v1/health";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

describe("GET /v1/health", () => {
  it("reports the version and commit after reading the migrated database", async () => {
    const response = await exports.default.fetch(healthUrl);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      version,
      commit: "local",
      d1Reachable: true,
      catalog: {
        steam: { status: "pending", last_completed_at: null, mapped_count: null },
        gog: { status: "pending", last_completed_at: null, mapped_count: null },
        igdb: { status: "disabled: no credentials" },
      },
      igdbDump: { status: "disabled: no credentials" },
    });
  });

  it("returns a reference ID and 503 when the database query fails", async () => {
    const response = await worker.fetch(new Request(healthUrl), { ...env, DB: env.UNMIGRATED_DB }, createExecutionContext());

    expect(response.status).toBe(503);
    const referenceId = response.headers.get("X-Request-Id");
    expect(referenceId).toMatch(/^[a-f0-9-]{36}$/);
    expect(await response.json()).toEqual({
      error: { code: "database_unavailable", message: "Database health check failed", referenceId },
    });
  });
});

it("returns JSON and a reference ID for unknown routes", async () => {
  const response = await exports.default.fetch("https://game-data-api.test/");

  expect(response.status).toBe(404);
  const referenceId = response.headers.get("X-Request-Id");
  expect(referenceId).toMatch(/^[a-f0-9-]{36}$/);
  expect(await response.json()).toEqual({
    error: { code: "not_found", message: "Route not found", referenceId },
  });
});

it("allows only GET on the health route", async () => {
  const response = await exports.default.fetch(healthUrl, { method: "POST" });

  expect(response.status).toBe(405);
  expect(response.headers.get("Allow")).toBe("GET");
  expect(await response.json()).toMatchObject({ error: { code: "method_not_allowed" } });
});
