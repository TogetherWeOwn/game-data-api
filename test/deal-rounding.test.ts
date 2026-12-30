import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { applyOffers } from "../src/prices/refresh";
import { fortunaAdapter } from "../src/stores/fortuna/adapter";
import { parseFortunaPrices } from "../src/stores/fortuna/parse";
import { FORTUNA_REGIONS, fortunaPriceEntry } from "../src/stores/fortuna/plan";
import { call, createAccount, migrate } from "./helpers";

interface Deals {
  items: { productId: string; price: { finalMinor: number; discountPercent: number } }[];
}

it("finds a sale at an exact half point in both deal searches", async () => {
  await migrate();
  const { key } = await createAccount({ plan: "business" });
  const [us] = FORTUNA_REGIONS;
  // [product, regular price, sale price, stated rate]
  const products = [
    ["half-point", 20, 8.5, 57.5],
    ["cent-dearer", 20, 8.51, 57.45],
    ["cent-cheaper", 20, 8.49, 57.55],
    ["tiny-discount", 100, 99.9, 0.1],
    ["full-price", 20, 20, 0],
    ["giveaway", 20, 0, 100],
  ] as const;
  const { offers, rejected } = parseFortunaPrices(
    JSON.stringify(
      products.map(([id, base_srp, discounted_srp, discount_rate]) => ({
        product_title: id,
        currency_code: us.currency,
        base_srp,
        discounted_srp,
        discount_rate,
      })),
    ),
    us,
    fortunaPriceEntry(us, 0, 0, Object.fromEntries(products.map(([id]) => [id, { id }]))),
  );
  expect(rejected).toEqual([]);
  await applyOffers(env, fortunaAdapter, {
    region: us.code,
    checkKey: "rounding",
    offers,
    unconfirmedIds: [],
    rawResponses: [],
    bodyHash: "rounding",
    fetchedAt: Date.now(),
  });

  const stored = await env.DB.prepare(
    `SELECT product_id || ' ' || final_minor || ' ' || discount_percent AS row FROM price_current
     ORDER BY discount_percent DESC, product_id`,
  ).all<{ row: string }>();
  const names = ({ items }: Deals) =>
    items.map(
      ({ productId, price }) => `${productId} ${price.finalMinor} ${price.discountPercent}`,
    );
  const search = async (min_discount: number) => {
    const rest = await call(`/v1/deals?store=fortuna&region=us&min_discount=${min_discount}`, {
      key,
    });
    const mcp = await call("/mcp", {
      key,
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "search_deals",
          arguments: { store: "fortuna", region: "us", min_discount },
        },
      }),
    });
    const { result } = await mcp.json<{ result: { structuredContent: Deals } }>();
    return { rest: names(await rest.json<Deals>()), mcp: names(result.structuredContent) };
  };

  const from58 = ["giveaway 0 100", "cent-cheaper 849 58", "half-point 850 58"];
  const from57 = [...from58, "cent-dearer 851 57"];
  const discounted = [...from57, "tiny-discount 9990 1"];
  expect({
    stored: stored.results.map(({ row }) => row),
    at1: await search(1),
    at57: await search(57),
    at58: await search(58),
    at59: await search(59),
  }).toEqual({
    stored: [...discounted, "full-price 2000 0"],
    at1: { rest: discounted, mcp: discounted },
    at57: { rest: from57, mcp: from57 },
    at58: { rest: from58, mcp: from58 },
    at59: { rest: ["giveaway 0 100"], mcp: ["giveaway 0 100"] },
  });
});
