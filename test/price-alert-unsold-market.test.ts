import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { call, createAccount, migrate } from "./helpers";

beforeAll(migrate);

it("refuses a rule for any store when no store sells in that region and currency", async () => {
  const { key } = await createAccount({ plan: "starter" });
  const gameId = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO games (id, slug, display_name, search_name, display_source) VALUES (?1, ?1, 'Test', 'test', 'igdb')",
  )
    .bind(gameId)
    .run();
  const register = (region: string, currency: string) =>
    call("/v1/price-alerts", {
      method: "POST",
      key,
      body: JSON.stringify({
        endpoint: "https://hooks.example.com/price",
        gameId,
        region,
        currency,
        dropPercent: 20,
      }),
    });

  for (const [region, currency] of [
    ["gb", "USD"],
    ["us", "EUR"],
  ]) {
    const refused = await register(region, currency);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: {
        code: "invalid_request",
        message: "No store publishes API prices for that region and currency",
      },
    });
  }
  expect((await register("gb", "GBP")).status).toBe(201);
  // Only some stores sell Japan in USD.
  expect((await register("jp", "USD")).status).toBe(201);
});
