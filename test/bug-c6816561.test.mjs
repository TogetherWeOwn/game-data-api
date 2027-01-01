import { createMessageBatch } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { importStoreGames } from "../src/catalog/repository";
import { dueListingMessages } from "../src/prices/listing";
import { handleQueue } from "../src/queue";
import { gamesplanetAdapter } from "../src/stores/gamesplanet/adapter";
import { call, createAccount, migrate } from "./helpers";

const products = [
  ["42-1", "'"],
  ["42-2", "&#0000039;"],
  ["42-3", "&#x000027;"],
  ["42-4", "&#00000039;"],
  ["42-5", "&#x0000027;"],
];
const edition = { external_ids: { steam: ["12345"] } };
let mappings;

beforeAll(async () => {
  await migrate();
  const { key } = await createAccount({ plan: "free" });
  await importStoreGames(env.DB, "steam", [
    { external_id: "12345", name: "Orbit Collector's Edition" },
  ]);
  const now = Date.UTC(2026, 11, 3, 12);
  await env.DB.prepare(
    "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('gamesplanet', ?1, ?1)",
  )
    .bind(now)
    .run();

  // Without a Steam ID in the feed, the catalog must match each product by title.
  const xml = products
    .map(
      ([id, apostrophe]) => `<product>
        <uid>${id}</uid><name>Orbit Collector${apostrophe}s Edition</name>
        <price>9.00</price><price_base>10.00</price_base>
        <country_whitelist/><country_blacklist/><steam_id/>
      </product>`,
    )
    .join("");
  const { messages } = await dueListingMessages(env, gamesplanetAdapter, now);
  const listings = messages.filter((job) => job.kind === "price.listing" && job.region === "us");
  const batch = createMessageBatch(
    "refresh",
    listings.map((body) => ({ id: body.entry.key, timestamp: now, attempts: 1, body })),
  );
  await handleQueue(batch, env, {
    now: () => now,
    fetchEntry: async () => new Response(`<products>${xml}</products>`),
  });

  const prices = await env.DB.prepare(
    `SELECT product_id FROM price_current
     WHERE store = 'gamesplanet' AND region = 'us' AND final_minor = 900
     ORDER BY product_id`,
  ).raw();
  expect(prices).toEqual(products.map(([id]) => [id]));

  const ids = products.map(([external_id]) => ({ provider: "gamesplanet", external_id }));
  const response = await call("/v1/games/mappings", {
    key,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids }),
  });
  expect(response.status).toBe(200);
  const { items } = await response.json();
  expect(items).toMatchObject(ids);
  mappings = Object.fromEntries(items.map(({ external_id, mapping }) => [external_id, mapping]));
});

it("maps Gamesplanet titles with literal and short numeric apostrophes to the same edition", () => {
  expect(mappings).toMatchObject({ "42-1": edition, "42-2": edition, "42-3": edition });
});

it("bug c6816561: extra zeros in XML apostrophe references preserve the Gamesplanet edition match", () => {
  expect(mappings).toMatchObject({ "42-4": edition, "42-5": edition });
});
