import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { NUUVEM_REGIONS, sellersEntry } from "../src/stores/nuuvem/plan";
import { call, createAccount, migrate } from "./helpers";

const named = "a".repeat(24);
const numeric = "b".repeat(24);

function card(id, name, quote = "&quot;") {
  const product = JSON.stringify({
    name,
    currency: "BRL",
    url: `https://www.nuuvem.com/br-en/item/${id}`,
  }).replaceAll('"', "&quot;");
  const price = JSON.stringify({ iv: 10, v: 1000 }).replaceAll('"', quote);
  return `<article class="product__available product__purchasable" data-product-id="${id}">
    <div data-price="${price}"></div>
    <div data-cart-button-product-data-value="${product}"></div>
  </article>`;
}

let items;
beforeAll(async () => {
  await migrate();
  const { key } = await createAccount({ plan: "internal" });
  const sweepAt = Date.now();
  await env.DB.prepare(
    "INSERT INTO store_canary (store, last_run_at, last_pass_at, enabled_at) VALUES ('nuuvem', ?1, ?1, ?1)",
  )
    .bind(sweepAt)
    .run();

  // Four other offers keep the widget at the 80% acceptance threshold if one is rejected.
  const widget = `<section id="home-products-best-sellers">
    ${card(numeric, "Sun &amp; Moon", "&#x22;")}
    ${card(named, "Blue Sky")}
    ${card("c".repeat(24), "Red Planet")}
    ${card("d".repeat(24), "Silver Lake")}
    ${card("e".repeat(24), "Green Valley")}
  </section>`;
  const body = {
    kind: "price.listing",
    store: "nuuvem",
    region: "br",
    entry: sellersEntry(NUUVEM_REGIONS[0]),
    sweep: "full",
    sweepAt,
    first: true,
  };
  const message = { body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
  const http = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(widget));
  try {
    await worker.queue({ messages: [message] }, env);
  } finally {
    http.mockRestore();
  }
  expect(message.ack).toHaveBeenCalledOnce();

  const response = await call(`/v1/prices/nuuvem?ids=${named},${numeric}&region=br`, { key });
  expect(response.status).toBe(200);
  items = (await response.json()).items;
  expect(items.map((item) => item.productId)).toEqual([named, numeric]);
});

const regularPrice = {
  status: "priced",
  price: { currency: "BRL", initialMinor: 1000, finalMinor: 1000, discountPercent: 0 },
};

it("returns the regular Nuuvem price when the price attribute uses &quot;", () => {
  expect(items[0]).toMatchObject({ prices: [regularPrice] });
});

it("bug 2900f8ef: returns the same Nuuvem price when the price attribute uses &#x22; for quotes", () => {
  expect(items[1]).toMatchObject({ prices: [regularPrice] });
});
